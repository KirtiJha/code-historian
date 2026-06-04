/**
 * Code Historian Extension
 * Main entry point
 */

import * as vscode from 'vscode';
import * as path from 'path';
import { EXTENSION_ID, EVENTS, EMBEDDING_MODELS } from './constants';
import { MetadataDatabase } from './database/metadata';
import { VectorStore } from './database/vectorStore';
import { CaptureEngine } from './services/capture';
import { EmbeddingService } from './services/embedding';
import { SearchEngine } from './services/search';
import { LLMOrchestrator } from './services/llm';
import { RestorationEngine } from './services/restoration';
import { HistoryCodeLensProvider } from './services/codeLens';
import { ChatParticipant } from './chat/participant';
import { WebviewProvider } from './webview/provider';
import { logger, LogLevel } from './utils/logger';
import { generateWorkspaceId, getRelativePath } from './utils';
import { eventEmitter } from './utils/events';
import { secrets } from './services/secrets';
import { LOCAL_EMBEDDING_DIMENSIONS } from './services/localEmbedding';
import type {
  WebviewToExtensionMessage,
  TimelineData,
  TimelineChange,
  SettingsData,
  StatusData,
} from './webview/types';
import type { Session, ChangeRecord, LLMConfig, EmbeddingConfig, CaptureConfig } from './types';

// Extension state
let metadataDb: MetadataDatabase;
let vectorStore: VectorStore;
let captureEngine: CaptureEngine;
let embeddingService: EmbeddingService;
let searchEngine: SearchEngine;
let llmOrchestrator: LLMOrchestrator;
let restorationEngine: RestorationEngine;
let codeLensProvider: HistoryCodeLensProvider | undefined;
let _chatParticipant: ChatParticipant;
let webviewProvider: WebviewProvider;
let currentSession: Session | null = null;
let statusBarItem: vscode.StatusBarItem;
let workspaceId: string;
let storagePath: string;
/** Resolves once the embedding service has finished (background) initialization. */
let embeddingInitTask: Promise<void> = Promise.resolve();

// Command IDs - must match package.json contributes.commands
const COMMANDS = {
  OPEN_TIMELINE: 'codeHistorian.openTimeline',
  SEARCH_HISTORY: 'codeHistorian.searchHistory',
  OPEN_SETTINGS: 'codeHistorian.openSettings',
  PAUSE_CAPTURE: 'codeHistorian.pauseCapture',
  RESUME_CAPTURE: 'codeHistorian.resumeCapture',
  CLEAR_HISTORY: 'codeHistorian.clearHistory',
  EXPORT_HISTORY: 'codeHistorian.exportHistory',
  SHOW_FILE_HISTORY: 'codeHistorian.showFileHistory',
  SHOW_SYMBOL_HISTORY: 'codeHistorian.showSymbolHistory',
  TOGGLE_BOOKMARK: 'codeHistorian.toggleBookmark',
} as const;

// Settings keys - must match keys registered in package.json
const SETTINGS = {
  CAPTURE_ENABLED: 'capture.enabled',
  DEBOUNCE_MS: 'capture.debounceMs',
  EXCLUDE_PATTERNS: 'capture.excludePatterns',
  MAX_FILE_SIZE: 'capture.maxFileSizeKB', // Note: capital KB in package.json
  EMBEDDING_PROVIDER: 'embedding.provider',
  EMBEDDING_MODEL: 'embedding.model',
  LLM_PROVIDER: 'llm.provider',
  LLM_MODEL: 'llm.model',
} as const;

/**
 * Extension activation
 */
export async function activate(context: vscode.ExtensionContext): Promise<void> {
  // Create output channel first so we can log
  const outputChannel = vscode.window.createOutputChannel('Code Historian');
  context.subscriptions.push(outputChannel);
  logger.initialize(outputChannel);

  // Default to INFO; set codeHistorian.debug to surface DEBUG diagnostics.
  const debugEnabled = vscode.workspace.getConfiguration(EXTENSION_ID).get<boolean>('debug', false);
  logger.setLevel(debugEnabled ? LogLevel.DEBUG : LogLevel.INFO);

  logger.info('Activating Code Historian extension');

  try {
    // Initialize status bar
    statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    statusBarItem.text = '$(history) Initializing...';
    statusBarItem.tooltip = 'Code Historian';
    statusBarItem.command = COMMANDS.OPEN_TIMELINE;
    statusBarItem.show();
    context.subscriptions.push(statusBarItem);

    // Load API keys from encrypted secret storage (migrating any plaintext keys
    // out of settings.json) before initializing services that consume them.
    await secrets.initialize(context);

    // Initialize services
    await initializeServices(context);

    // Enforce the retention policy in the background (prune old changes/vectors).
    void enforceRetention();

    // Register commands
    registerCommands(context);

    // Register webview
    registerWebview(context);

    // Register chat participant
    registerChatParticipant(context);

    // Start capture if enabled
    const config = vscode.workspace.getConfiguration(EXTENSION_ID);
    if (config.get(SETTINGS.CAPTURE_ENABLED, true)) {
      await startCapture();
    }

    // Process any pending changes without embeddings (background task)
    // Only try this if we have a configured cloud provider (HuggingFace/OpenAI) with an API key
    // or if Ollama is confirmed running
    const embeddingConfig = getEmbeddingConfig();
    const hasCloudApiKey = embeddingConfig.apiKey && embeddingConfig.apiKey.length > 0;
    const isCloudProvider = ['huggingface', 'openai'].includes(embeddingConfig.provider);

    // Wait for embedding init (and any backend re-index) to finish, then drain
    // the backlog of changes that don't yet have embeddings. All in the
    // background so activation isn't blocked on the model download.
    embeddingInitTask
      .then(() => {
        if (!embeddingService.isConfigured() || (isCloudProvider && !hasCloudApiKey)) {
          // Cloud providers need an API key; local/ollama can proceed.
          logger.info('Embedding service not fully configured - skipping background embedding');
          return 0;
        }
        return embeddingService.embedAllPending(workspaceId);
      })
      .then(count => {
        if (count > 0) {
          logger.info(`Processed ${count} pending changes for embeddings`);
        }
      })
      .catch(err => {
        // Expected if Ollama isn't running or other provider issues.
        logger.debug('Background embedding processing skipped:', err.message || err);
      });

    // Update status bar
    statusBarItem.text = '$(history) Code Historian';
    statusBarItem.tooltip = 'Code Historian - Click to show timeline';

    logger.info('Code Historian extension activated successfully');
    vscode.window.showInformationMessage('Code Historian is now active');
  } catch (error) {
    logger.error('Failed to activate extension', error as Error);
    statusBarItem.text = '$(error) Code Historian';
    statusBarItem.tooltip = 'Code Historian - Initialization failed';
    vscode.window.showErrorMessage(`Failed to activate Code Historian: ${error}`);
  }
}

/**
 * Extension deactivation
 */
export async function deactivate(): Promise<void> {
  logger.info('Deactivating Code Historian extension');

  try {
    // Stop capture
    if (captureEngine) {
      await captureEngine.stop();
    }

    // End current session
    if (currentSession && metadataDb) {
      metadataDb.endSession(currentSession.id);
    }

    // Close databases
    if (metadataDb) {
      metadataDb.close();
    }

    logger.info('Code Historian extension deactivated');
  } catch (error) {
    logger.error('Error during deactivation', error as Error);
  }
}

/**
 * Initialize all services
 */
async function initializeServices(context: vscode.ExtensionContext): Promise<void> {
  storagePath = context.globalStorageUri.fsPath;
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
  workspaceId = generateWorkspaceId(workspaceRoot);

  // Initialize databases
  metadataDb = new MetadataDatabase(storagePath);
  await metadataDb.initialize();

  // Get embedding config first to determine vector dimensions
  const embeddingConfig = getEmbeddingConfig();

  // Initialize vector store with correct dimensions for the embedding model
  vectorStore = new VectorStore(storagePath, embeddingConfig.dimensions);
  await vectorStore.initialize();

  // Initialize embedding service. The built-in neural backend may need to
  // download model weights on first run, so initialization (and the follow-up
  // re-index check) runs in the background and must NOT block activation. Other
  // services only hold a reference; they call into it lazily once it's ready.
  embeddingService = new EmbeddingService(embeddingConfig, vectorStore, metadataDb);
  embeddingInitTask = embeddingService
    .initialize()
    .then(() => reindexIfBackendChanged())
    .then(() => undefined)
    .catch(err => {
      logger.warn('Embedding initialization failed', err as Error);
    });

  // Initialize search engine
  // Note: Cross-encoder reranking is disabled because HuggingFace's free inference API
  // doesn't support cross-encoder models (bge-reranker, ms-marco, etc.)
  // The hybrid search with RRF (Reciprocal Rank Fusion) provides good results without reranking
  searchEngine = new SearchEngine(vectorStore, metadataDb, embeddingService, workspaceId);

  // Enable the built-in local reranker by default: it re-scores the top hybrid
  // candidates with BM25 lexical relevance, needs no API key or network call,
  // and improves ordering for free. Cloud rerankers (Cohere / a dedicated
  // HuggingFace endpoint) can be wired in via updateRerankerConfig if desired.
  searchEngine.updateRerankerConfig({ provider: 'local', model: 'local' });
  searchEngine.setRerankerEnabled(true);

  // Initialize LLM orchestrator
  const llmConfig = getLLMConfig();
  llmOrchestrator = new LLMOrchestrator(llmConfig);

  // Initialize restoration engine
  restorationEngine = new RestorationEngine(workspaceRoot, metadataDb, storagePath);

  // Register the inline-history CodeLens provider.
  codeLensProvider = new HistoryCodeLensProvider(metadataDb, workspaceId, workspaceRoot);
  context.subscriptions.push(
    vscode.languages.registerCodeLensProvider({ scheme: 'file' }, codeLensProvider),
    codeLensProvider
  );

  // Initialize capture engine
  const captureConfig = getCaptureConfig();
  captureEngine = new CaptureEngine(context, workspaceRoot, metadataDb, captureConfig);

  // Connect capture engine to embedding service via events.
  // We embed on CHANGES_FLUSHED (after the rows are inserted) rather than on
  // CHANGE_CAPTURED. Embedding earlier would call updateEmbeddingId() before the
  // row exists, leaving embedding_id NULL and causing the change to be
  // re-embedded (a duplicate vector) on every restart.
  context.subscriptions.push(
    eventEmitter.on(EVENTS.CHANGES_FLUSHED, async (changes: ChangeRecord[]) => {
      try {
        if (embeddingService.isConfigured()) {
          await embeddingService.processChanges(changes);
          // Refresh CodeLens so new history shows up inline.
          codeLensProvider?.refresh();
        }
      } catch (error) {
        logger.warn('Failed to generate embeddings for flushed changes:', error as Error);
        // Don't throw - embedding failure shouldn't block capture
      }
    })
  );

  // Create initial session
  currentSession = metadataDb.createSession(workspaceId);
  logger.info(`Created session: ${currentSession.id}`);
}

/**
 * Register all commands
 */
function registerCommands(context: vscode.ExtensionContext): void {
  // Open timeline command
  context.subscriptions.push(
    vscode.commands.registerCommand(COMMANDS.OPEN_TIMELINE, async () => {
      await vscode.commands.executeCommand('workbench.view.extension.codeHistorian');
    })
  );

  // Search history command
  context.subscriptions.push(
    vscode.commands.registerCommand(COMMANDS.SEARCH_HISTORY, async () => {
      const query = await vscode.window.showInputBox({
        prompt: 'Search your code history',
        placeHolder: 'Enter search query...',
      });

      if (query) {
        const results = await searchEngine.search({
          naturalLanguage: query,
          hybridParams: { vectorWeight: 0.7, keywordWeight: 0.3, rerankTopK: 20 },
        });

        // Show results in webview
        webviewProvider.postMessage({
          type: 'searchResults',
          data: {
            results: results.map(r => ({
              change: convertToTimelineChange(r.change),
              score: r.score,
              highlights: [],
            })),
            total: results.length,
            query,
            executionTime: 0,
          },
        });
      }
    })
  );

  // Show file history command
  context.subscriptions.push(
    vscode.commands.registerCommand(COMMANDS.SHOW_FILE_HISTORY, async (uri?: vscode.Uri) => {
      const fileUri = uri || vscode.window.activeTextEditor?.document.uri;
      if (!fileUri) {
        vscode.window.showWarningMessage('No file selected');
        return;
      }

      const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
      const relativePath = getRelativePath(fileUri.fsPath, workspaceRoot);
      const changes = metadataDb.getChangesForFile(workspaceId, relativePath, 200);

      if (changes.length === 0) {
        vscode.window.showInformationMessage('No history found for this file');
        return;
      }

      await vscode.commands.executeCommand('workbench.view.extension.codeHistorian');

      // Show results in webview
      webviewProvider.postMessage({
        type: 'searchResults',
        data: {
          results: changes.map((c: ChangeRecord) => ({
            change: convertToTimelineChange(c),
            score: 1.0,
            highlights: [],
          })),
          total: changes.length,
          query: `File: ${fileUri.fsPath}`,
          executionTime: 0,
        },
      });
    })
  );

  // Resume capture command
  context.subscriptions.push(
    vscode.commands.registerCommand(COMMANDS.RESUME_CAPTURE, async () => {
      await startCapture();
      vscode.window.showInformationMessage('Code capture resumed');
    })
  );

  // Pause capture command
  context.subscriptions.push(
    vscode.commands.registerCommand(COMMANDS.PAUSE_CAPTURE, async () => {
      await captureEngine.stop();
      updateStatusBar(false);
      vscode.window.showInformationMessage('Code capture paused');
    })
  );

  // Export history command
  context.subscriptions.push(
    vscode.commands.registerCommand(COMMANDS.EXPORT_HISTORY, async () => {
      const format = await vscode.window.showQuickPick(['JSON', 'Markdown', 'HTML'], {
        placeHolder: 'Select export format',
      });

      if (format) {
        const uri = await vscode.window.showSaveDialog({
          defaultUri: vscode.Uri.file(`code-history.${format.toLowerCase()}`),
          filters: {
            [format]: [format.toLowerCase()],
          },
        });

        if (uri) {
          try {
            const changes = metadataDb.getChanges(workspaceId);
            const content = exportHistory(
              changes,
              format.toLowerCase() as 'json' | 'markdown' | 'html'
            );
            await vscode.workspace.fs.writeFile(uri, Buffer.from(content));
            vscode.window.showInformationMessage(`History exported to ${uri.fsPath}`);
          } catch (error) {
            vscode.window.showErrorMessage(`Export failed: ${error}`);
          }
        }
      }
    })
  );

  // Clear history command
  context.subscriptions.push(
    vscode.commands.registerCommand(COMMANDS.CLEAR_HISTORY, async () => {
      const confirm = await vscode.window.showWarningMessage(
        'Are you sure you want to clear all history? This cannot be undone.',
        { modal: true },
        'Yes, Clear All'
      );

      if (confirm === 'Yes, Clear All') {
        try {
          metadataDb.deleteOldChanges(workspaceId, 0); // Delete all by passing 0 days
          await vectorStore.clear();
          vscode.window.showInformationMessage('History cleared successfully');
        } catch (error) {
          vscode.window.showErrorMessage(`Failed to clear history: ${error}`);
        }
      }
    })
  );

  // Open settings command
  context.subscriptions.push(
    vscode.commands.registerCommand(COMMANDS.OPEN_SETTINGS, () => {
      vscode.commands.executeCommand('workbench.action.openSettings', EXTENSION_ID);
    })
  );

  // Show symbol history command — time-travel a single function/class/variable
  context.subscriptions.push(
    vscode.commands.registerCommand(COMMANDS.SHOW_SYMBOL_HISTORY, async (symbolArg?: string) => {
      let symbol = typeof symbolArg === 'string' ? symbolArg : undefined;

      // No argument (invoked from palette/context menu): prompt, defaulting to
      // the word under the cursor.
      if (!symbol) {
        const editor = vscode.window.activeTextEditor;
        let defaultSymbol = '';
        if (editor) {
          const range = editor.document.getWordRangeAtPosition(editor.selection.active);
          if (range) {
            defaultSymbol = editor.document.getText(range);
          }
        }

        symbol = await vscode.window.showInputBox({
          prompt: 'Show history for symbol (function, class, or variable name)',
          placeHolder: 'e.g. parseConfig',
          value: defaultSymbol,
        });
      }

      if (!symbol) {
        return;
      }

      const changes = metadataDb.getSymbolHistory(workspaceId, symbol, 100);
      if (changes.length === 0) {
        vscode.window.showInformationMessage(`No history found for symbol "${symbol}"`);
        return;
      }

      await vscode.commands.executeCommand('workbench.view.extension.codeHistorian');
      webviewProvider.postMessage({
        type: 'searchResults',
        data: {
          results: changes.map((c: ChangeRecord) => ({
            change: convertToTimelineChange(c),
            score: 1.0,
            highlights: [],
          })),
          total: changes.length,
          query: `Symbol: ${symbol}`,
          executionTime: 0,
        },
      });
    })
  );

  // Toggle bookmark (pin/unpin) for a change
  context.subscriptions.push(
    vscode.commands.registerCommand(
      COMMANDS.TOGGLE_BOOKMARK,
      async (changeId?: string, label?: string) => {
        if (!changeId) {
          vscode.window.showWarningMessage('No change selected to bookmark');
          return;
        }
        if (metadataDb.isBookmarked(changeId)) {
          metadataDb.removeBookmark(changeId);
          await webviewProvider.sendToast('info', 'Bookmark removed');
        } else {
          metadataDb.addBookmark(workspaceId, changeId, label);
          await webviewProvider.sendToast('success', 'Change bookmarked');
        }
      }
    )
  );
}

/**
 * Register webview provider
 */
function registerWebview(context: vscode.ExtensionContext): void {
  webviewProvider = new WebviewProvider(context.extensionUri, handleWebviewMessage);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(WebviewProvider.viewType, webviewProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );
}

/**
 * Register chat participant
 */
function registerChatParticipant(context: vscode.ExtensionContext): void {
  _chatParticipant = new ChatParticipant(context, searchEngine, llmOrchestrator, restorationEngine);
}

/**
 * Handle messages from webview
 */
async function handleWebviewMessage(message: WebviewToExtensionMessage): Promise<void> {
  try {
    switch (message.type) {
      case 'ready':
        await sendStatus();
        break;

      case 'getTimeline': {
        const data = message.data;
        const filters = {
          timeRange:
            data.dateFrom || data.dateTo
              ? {
                  start: data.dateFrom || 0,
                  end: data.dateTo || Date.now(),
                }
              : undefined,
          filePatterns: data.filePath ? [data.filePath] : undefined,
        };

        const changes = metadataDb.getChanges(
          workspaceId,
          filters,
          data.pageSize || 50,
          ((data.page || 1) - 1) * (data.pageSize || 50)
        );

        const timelineData: TimelineData = {
          changes: changes.map(convertToTimelineChange),
          total: changes.length,
          page: data.page || 1,
          pageSize: data.pageSize || 50,
          hasMore: changes.length === (data.pageSize || 50),
          groupedByDate: groupChangesByDate(changes.map(convertToTimelineChange)),
        };

        await webviewProvider.postMessage({ type: 'timeline', data: timelineData });
        break;
      }

      case 'getChangeDetails': {
        const change = metadataDb.getChange(message.data.changeId);
        if (change) {
          // Try to get actual file size from disk
          let fileSize = 0;
          try {
            const fs = await import('fs');
            const stats = fs.statSync(change.absolutePath);
            fileSize = stats.size;
          } catch {
            // File might not exist anymore, use estimate from totalLines
            fileSize = change.totalLines * 40; // ~40 bytes per line estimate
          }

          await webviewProvider.postMessage({
            type: 'changeDetails',
            data: {
              change: convertToTimelineChange(change),
              diff: {
                oldContent: change.contentBefore || '',
                newContent: change.contentAfter || '',
                rawDiff: change.diff || '', // Send the unified diff string
                hunks: [],
                stats: {
                  additions: change.linesAdded || 0,
                  deletions: change.linesDeleted || 0,
                  changes: (change.linesAdded || 0) + (change.linesDeleted || 0),
                },
              },
              context: {
                relatedChanges: [],
              },
              metadata: {
                fileSize,
                totalLines: change.totalLines || 0,
                encoding: 'utf-8',
                eol: '\n',
                absolutePath: change.absolutePath,
                gitAuthor: change.gitAuthor,
                activeFunction: change.activeFunction,
                activeClass: change.activeClass,
              },
            },
          });
        }
        break;
      }

      case 'search': {
        const results = await searchEngine.search({
          naturalLanguage: message.data.query,
          hybridParams: {
            vectorWeight: 0.7,
            keywordWeight: 0.3,
            rerankTopK: message.data.limit || 20,
          },
        });

        await webviewProvider.postMessage({
          type: 'searchResults',
          data: {
            results: results.map(r => ({
              change: convertToTimelineChange(r.change),
              score: r.score,
              highlights: [],
            })),
            total: results.length,
            query: message.data.query,
            executionTime: 0,
          },
        });
        break;
      }

      case 'restore': {
        // Note: targetPath can be relative - the RestorationEngine will resolve it
        // If targetPath is provided but relative, resolve it to absolute
        let targetPath = message.data.targetPath;
        if (targetPath && !targetPath.startsWith('/')) {
          const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
          if (workspaceFolder) {
            targetPath = vscode.Uri.joinPath(workspaceFolder.uri, targetPath).fsPath;
          }
        }
        
        try {
          const result = await restorationEngine.restore({
            changeId: message.data.changeId,
            targetPath: targetPath,
            dryRun: false,
          });

          if (result.success) {
            await webviewProvider.sendToast('success', `Restored ${result.linesRestored} line(s)`);
            codeLensProvider?.refresh();

            // Offer a one-click Undo via a native notification when a backup
            // was created.
            if (result.backupId) {
              const backupId = result.backupId;
              void vscode.window
                .showInformationMessage(`Restored ${result.linesRestored} line(s).`, 'Undo')
                .then(async choice => {
                  if (choice === 'Undo') {
                    const undone = await restorationEngine.undoRestoration(backupId);
                    await webviewProvider.sendToast(
                      undone ? 'info' : 'error',
                      undone ? 'Restore undone' : 'Could not undo restore'
                    );
                  }
                });
            }
          } else {
            await webviewProvider.sendToast('error', `Restoration failed: ${result.error}`);
          }
        } catch (error) {
          logger.error(`Restoration failed`, error as Error);
          await webviewProvider.sendToast('error', `Restoration failed: ${(error as Error).message}`);
        }
        break;
      }

      case 'compareWithCurrent': {
        // Reuse the restoration preview, which opens VS Code's native diff
        // editor (current file ↔ the file as it was before this change).
        try {
          await restorationEngine.previewRestoration(message.data.changeId);
        } catch (error) {
          await webviewProvider.sendToast(
            'error',
            `Cannot compare: ${(error as Error).message}`
          );
        }
        break;
      }

      case 'openDiff': {
        try {
          await restorationEngine.openDiff(message.data.changeId);
        } catch (error) {
          await webviewProvider.sendToast('error', `Cannot open diff: ${(error as Error).message}`);
        }
        break;
      }

      case 'getSettings': {
        await webviewProvider.postMessage({ type: 'settings', data: getCurrentSettings() });
        break;
      }

      case 'updateSettings': {
        // Note: settings payloads can contain API keys, so we don't log them.
        await updateSettings(message.data);
        // Send back the confirmed settings from VS Code configuration
        const confirmedSettings = getCurrentSettings();
        await webviewProvider.postMessage({ type: 'settings', data: confirmedSettings });
        await webviewProvider.sendToast('success', 'Settings saved');
        break;
      }

      case 'openFile': {
        // Handle both relative and absolute paths
        let filePath = message.data.filePath;
        if (!filePath.startsWith('/')) {
          // Relative path - resolve against workspace root
          const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
          if (workspaceFolder) {
            filePath = vscode.Uri.joinPath(workspaceFolder.uri, filePath).fsPath;
          }
        }
        
        try {
          const uri = vscode.Uri.file(filePath);
          const doc = await vscode.workspace.openTextDocument(uri);
          const editor = await vscode.window.showTextDocument(doc);
          if (message.data.line) {
            const position = new vscode.Position(message.data.line - 1, 0);
            editor.selection = new vscode.Selection(position, position);
            editor.revealRange(new vscode.Range(position, position));
          }
        } catch (error) {
          logger.error(`Failed to open file: ${filePath}`, error as Error);
          await webviewProvider.sendToast('error', `Failed to open file: ${(error as Error).message}`);
        }
        break;
      }

      case 'refresh':
        await sendStatus();
        break;

      case 'getBookmarkIds': {
        await sendBookmarkIds();
        break;
      }

      case 'toggleBookmark': {
        const { changeId } = message.data;
        if (metadataDb.isBookmarked(changeId)) {
          metadataDb.removeBookmark(changeId);
        } else {
          metadataDb.addBookmark(workspaceId, changeId);
        }
        await sendBookmarkIds();
        break;
      }

      case 'getBookmarks': {
        const bookmarks = metadataDb.getBookmarks(workspaceId, 200);
        await webviewProvider.postMessage({
          type: 'searchResults',
          data: {
            results: bookmarks.map(c => ({
              change: convertToTimelineChange(c),
              score: 1.0,
              highlights: [],
            })),
            total: bookmarks.length,
            query: '★ Bookmarks',
            executionTime: 0,
          },
        });
        break;
      }

      case 'symbolHistory': {
        const symbol = message.data.symbol?.trim();
        if (!symbol) {
          break;
        }
        const changes = metadataDb.getSymbolHistory(workspaceId, symbol, 100);
        await webviewProvider.postMessage({
          type: 'searchResults',
          data: {
            results: changes.map(c => ({
              change: convertToTimelineChange(c),
              score: 1.0,
              highlights: [],
            })),
            total: changes.length,
            query: `Symbol: ${symbol}`,
            executionTime: 0,
          },
        });
        break;
      }

      case 'chat': {
        // Handle AI chat from the webview with LLM-powered responses
        const chatMessage = message.data.message;
        try {
          // First, search for relevant changes
          const searchResults = await searchEngine.search({
            naturalLanguage: chatMessage,
          });

          // Extract the change records for LLM context
          const contextChanges = searchResults.slice(0, 5).map(r => r.change);

          // Check if LLM is available
          if (!llmOrchestrator.isAvailable()) {
            // Fallback to just showing search results
            if (searchResults.length > 0) {
              await webviewProvider.postMessage({
                type: 'chatResponse',
                data: {
                  query: chatMessage,
                  response:
                    `I found ${searchResults.length} relevant changes but AI responses require an LLM to be configured. Here's what I found:\n\n` +
                    searchResults
                      .slice(0, 5)
                      .map(
                        (r, i) =>
                          `${i + 1}. **${r.change.filePath}** - ${r.change.eventType} (${new Date(r.change.timestamp).toLocaleString()})\n   +${r.change.linesAdded}/-${r.change.linesDeleted} lines`
                      )
                      .join('\n\n') +
                    '\n\nConfigure an LLM in Settings for AI-powered answers.',
                  sources: searchResults.slice(0, 5).map(r => ({
                    changeId: r.change.id,
                    filePath: r.change.filePath,
                    timestamp: r.change.timestamp,
                    score: r.score,
                  })),
                },
              });
            } else {
              await webviewProvider.postMessage({
                type: 'chatResponse',
                data: {
                  query: chatMessage,
                  response:
                    'No relevant changes found in your code history. Try a different query or make some code changes first.',
                  sources: [],
                },
              });
            }
            return;
          }

          // Send initial response to show we're working
          await webviewProvider.postMessage({
            type: 'chatResponse',
            data: {
              query: chatMessage,
              response: '',
              sources: searchResults.slice(0, 5).map(r => ({
                changeId: r.change.id,
                filePath: r.change.filePath,
                timestamp: r.change.timestamp,
                score: r.score,
              })),
              isStreaming: true,
            },
          });

          // Use LLM with streaming to generate response
          const messages = [{ role: 'user' as const, content: chatMessage }];

          let fullResponse = '';
          for await (const chunk of llmOrchestrator.streamChat(messages, contextChanges)) {
            fullResponse += chunk;
            await webviewProvider.postMessage({
              type: 'chatResponseChunk',
              data: { chunk },
            });
          }

          // Send end signal
          await webviewProvider.postMessage({
            type: 'chatResponseEnd',
            data: { query: chatMessage },
          });
        } catch (error) {
          logger.error('Chat query failed', error as Error);
          await webviewProvider.postMessage({
            type: 'chatResponse',
            data: {
              query: chatMessage,
              response: `Sorry, I encountered an error: ${(error as Error).message}. Please check your LLM settings.`,
              sources: [],
            },
          });
        }
        break;
      }

      case 'exportHistory': {
        await vscode.commands.executeCommand(COMMANDS.EXPORT_HISTORY);
        break;
      }

      case 'clearHistory': {
        await vscode.commands.executeCommand(COMMANDS.CLEAR_HISTORY);
        break;
      }

      case 'testConnection': {
        const { provider } = message.data;
        try {
          if (provider === 'embedding') {
            // Test embedding connection
            const config = vscode.workspace.getConfiguration('codeHistorian');
            const embeddingProvider = config.get<string>('embedding.provider', 'ollama');

            if (embeddingProvider === 'ollama') {
              // Test Ollama connection
              const baseUrl = config.get<string>(
                'embedding.ollamaBaseUrl',
                'http://localhost:11434'
              );
              const response = await fetch(`${baseUrl}/api/version`);
              if (!response.ok) {
                throw new Error(`Ollama not reachable at ${baseUrl}`);
              }
              await webviewProvider.postMessage({
                type: 'testConnectionResult',
                data: {
                  success: true,
                  provider: 'embedding',
                  message: `Connected to Ollama at ${baseUrl}`,
                },
              });
            } else if (embeddingProvider === 'huggingface') {
              // Test HuggingFace API
              const apiKey = secrets.get('embedding.huggingfaceApiKey') ?? config.get<string>('embedding.huggingfaceApiKey', '');
              if (!apiKey) {
                throw new Error('HuggingFace API key not configured');
              }
              const model = config.get<string>('embedding.model', 'BAAI/bge-large-en-v1.5');
              const response = await fetch(
                `https://api-inference.huggingface.co/pipeline/feature-extraction/${model}`,
                {
                  method: 'POST',
                  headers: {
                    Authorization: `Bearer ${apiKey}`,
                    'Content-Type': 'application/json',
                  },
                  body: JSON.stringify({ inputs: 'test' }),
                }
              );
              if (!response.ok) {
                const text = await response.text();
                throw new Error(`HuggingFace API error: ${text}`);
              }
              await webviewProvider.postMessage({
                type: 'testConnectionResult',
                data: {
                  success: true,
                  provider: 'embedding',
                  message: `Connected to HuggingFace (${model})`,
                },
              });
            } else if (embeddingProvider === 'openai') {
              // Test OpenAI API
              const apiKey = secrets.get('embedding.openaiApiKey') ?? config.get<string>('embedding.openaiApiKey', '');
              if (!apiKey) {
                throw new Error('OpenAI API key not configured');
              }
              const response = await fetch('https://api.openai.com/v1/models', {
                headers: { Authorization: `Bearer ${apiKey}` },
              });
              if (!response.ok) {
                throw new Error('OpenAI API key is invalid');
              }
              await webviewProvider.postMessage({
                type: 'testConnectionResult',
                data: {
                  success: true,
                  provider: 'embedding',
                  message: 'Connected to OpenAI Embeddings API',
                },
              });
            }
          } else if (provider === 'llm') {
            // Test LLM connection
            const config = vscode.workspace.getConfiguration('codeHistorian');
            const llmProvider = config.get<string>('llm.provider', 'ollama');

            if (llmProvider === 'ollama') {
              const baseUrl = config.get<string>('llm.ollamaBaseUrl', 'http://localhost:11434');
              const response = await fetch(`${baseUrl}/api/version`);
              if (!response.ok) {
                throw new Error(`Ollama not reachable at ${baseUrl}`);
              }
              await webviewProvider.postMessage({
                type: 'testConnectionResult',
                data: {
                  success: true,
                  provider: 'llm',
                  message: `Connected to Ollama at ${baseUrl}`,
                },
              });
            } else if (llmProvider === 'openai') {
              const apiKey = secrets.get('llm.openaiApiKey') ?? config.get<string>('llm.openaiApiKey', '');
              if (!apiKey) {
                throw new Error('OpenAI API key not configured');
              }
              const response = await fetch('https://api.openai.com/v1/models', {
                headers: { Authorization: `Bearer ${apiKey}` },
              });
              if (!response.ok) {
                throw new Error('OpenAI API key is invalid');
              }
              await webviewProvider.postMessage({
                type: 'testConnectionResult',
                data: { success: true, provider: 'llm', message: 'Connected to OpenAI API' },
              });
            } else if (llmProvider === 'anthropic') {
              const apiKey = secrets.get('llm.anthropicApiKey') ?? config.get<string>('llm.anthropicApiKey', '');
              if (!apiKey) {
                throw new Error('Anthropic API key not configured');
              }
              // Anthropic doesn't have a simple test endpoint, so we just validate the key format
              if (!apiKey.startsWith('sk-ant-')) {
                throw new Error('Anthropic API key format is invalid (should start with sk-ant-)');
              }
              await webviewProvider.postMessage({
                type: 'testConnectionResult',
                data: { success: true, provider: 'llm', message: 'Anthropic API key configured' },
              });
            } else if (llmProvider === 'google') {
              const apiKey = secrets.get('llm.googleApiKey') ?? config.get<string>('llm.googleApiKey', '');
              if (!apiKey) {
                throw new Error('Google API key not configured');
              }
              await webviewProvider.postMessage({
                type: 'testConnectionResult',
                data: { success: true, provider: 'llm', message: 'Google API key configured' },
              });
            }
          }
        } catch (error) {
          await webviewProvider.postMessage({
            type: 'testConnectionResult',
            data: { success: false, provider, message: String(error) },
          });
        }
        break;
      }
    }
  } catch (error) {
    logger.error('Error handling webview message', error as Error);
    await webviewProvider.sendError('An error occurred', String(error));
  }
}

/**
 * Start capture engine
 */
async function startCapture(): Promise<void> {
  if (!currentSession) {
    currentSession = metadataDb.createSession(workspaceId);
  }

  await captureEngine.start();
  updateStatusBar(true);
}

/**
 * Enforce the retention policy: prune changes (and their vectors) older than
 * the configured maxHistoryDays, then vacuum to reclaim disk space.
 */
async function enforceRetention(): Promise<void> {
  try {
    const config = vscode.workspace.getConfiguration(EXTENSION_ID);
    const maxHistoryDays = config.get('capture.maxHistoryDays', 90);
    if (!maxHistoryDays || maxHistoryDays <= 0) {
      return;
    }

    // Cascade delete into the vector store first so we don't orphan vectors.
    const expiredIds = metadataDb.getExpiredChangeIds(workspaceId, maxHistoryDays);
    if (expiredIds.length === 0) {
      return;
    }

    try {
      await vectorStore.deleteVectorsByChangeIds(expiredIds);
    } catch (error) {
      logger.warn('Failed to prune expired vectors', error as Error);
    }

    const deleted = metadataDb.deleteOldChanges(workspaceId, maxHistoryDays);
    if (deleted > 0) {
      metadataDb.vacuum();
      logger.info(`Retention: pruned ${deleted} change(s) older than ${maxHistoryDays} days`);
    }
  } catch (error) {
    logger.warn('Retention enforcement skipped', error as Error);
  }
}

/**
 * Update status bar
 */
function updateStatusBar(capturing: boolean): void {
  if (capturing) {
    statusBarItem.text = '$(record) Code Historian';
    statusBarItem.tooltip = 'Code Historian - Capturing changes';
    statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
  } else {
    statusBarItem.text = '$(history) Code Historian';
    statusBarItem.tooltip = 'Code Historian - Click to show timeline';
    statusBarItem.backgroundColor = undefined;
  }
}

/**
 * Send status to webview
 */
async function sendStatus(): Promise<void> {
  const stats = metadataDb.getStats(workspaceId);

  const status: StatusData = {
    indexing: {
      active: false,
      progress: 100,
      totalFiles: stats.totalFiles,
      processedFiles: stats.totalFiles,
    },
    stats: {
      totalChanges: stats.totalChanges,
      totalFiles: stats.totalFiles,
      totalSessions: stats.totalSessions,
      storageUsedMb: 0,
      lastCaptureTime: stats.newestChange,
    },
    health: {
      database: 'ok',
      vectorStore: vectorStore ? 'ok' : 'initializing',
      embedding: 'ok',
      llm: llmOrchestrator ? 'ok' : 'not-configured',
    },
  };

  await webviewProvider.postMessage({ type: 'status', data: status });
}

/**
 * Send the set of bookmarked change IDs to the webview.
 */
async function sendBookmarkIds(): Promise<void> {
  const ids = metadataDb.getBookmarks(workspaceId, 1000).map(c => c.id);
  await webviewProvider.postMessage({ type: 'bookmarkIds', data: { ids } });
}

/**
 * Get current settings
 */
function getCurrentSettings(): SettingsData {
  const config = vscode.workspace.getConfiguration(EXTENSION_ID);

  return {
    capture: {
      enabled: config.get(SETTINGS.CAPTURE_ENABLED, true),
      autoCapture: config.get(SETTINGS.CAPTURE_ENABLED, true), // Same as enabled - no separate setting in package.json
      debounceMs: config.get(SETTINGS.DEBOUNCE_MS, 1000),
      excludePatterns: config.get(SETTINGS.EXCLUDE_PATTERNS, ['**/node_modules/**', '**/.git/**']),
      maxFileSizeKb: config.get(SETTINGS.MAX_FILE_SIZE, 500),
    },
    embedding: {
      provider: config.get(SETTINGS.EMBEDDING_PROVIDER, 'local') as
        | 'local'
        | 'ollama'
        | 'huggingface'
        | 'openai',
      model: config.get(SETTINGS.EMBEDDING_MODEL, 'nomic-embed-text'),
      batchSize: 32,
      ollamaUrl: config.get('embedding.ollamaEndpoint', 'http://localhost:11434'),
      openaiApiKey: secrets.get('embedding.openaiApiKey') ?? config.get('embedding.openaiApiKey'),
      huggingfaceApiKey:
        secrets.get('embedding.huggingfaceApiKey') ?? config.get('embedding.huggingfaceApiKey'),
    },
    llm: {
      provider: config.get(SETTINGS.LLM_PROVIDER, 'ollama') as
        | 'openai'
        | 'anthropic'
        | 'ollama'
        | 'google',
      model: config.get(SETTINGS.LLM_MODEL, 'llama3.1'),
      temperature: config.get('llm.temperature', 0.3),
      maxTokens: config.get('llm.maxTokens', 4096),
      streaming: config.get('llm.streaming', true),
      ollamaUrl: config.get('llm.ollamaEndpoint', 'http://localhost:11434'),
      openaiApiKey: secrets.get('llm.openaiApiKey') ?? config.get('llm.openaiApiKey'),
      anthropicApiKey: secrets.get('llm.anthropicApiKey') ?? config.get('llm.anthropicApiKey'),
      googleApiKey: secrets.get('llm.googleApiKey') ?? config.get('llm.googleApiKey'),
    },
    storage: {
      maxChanges: config.get('storage.maxChanges', 10000),
      retentionDays: config.get('storage.retentionDays', 30),
      compressionEnabled: config.get('storage.compressionEnabled', true),
    },
    ui: {
      theme: config.get('ui.theme', 'auto') as 'light' | 'dark' | 'auto',
      compactMode: config.get('ui.compactMode', false),
      showLineNumbers: config.get('ui.showLineNumbers', true),
      diffStyle: config.get('ui.diffStyle', 'split') as 'split' | 'unified' | 'inline',
    },
  };
}

/**
 * Update settings
 */
async function updateSettings(settings: Partial<SettingsData>): Promise<void> {
  const config = vscode.workspace.getConfiguration(EXTENSION_ID);

  // Capture settings
  if (settings.capture) {
    if (settings.capture.enabled !== undefined) {
      await config.update(
        'capture.enabled',
        settings.capture.enabled,
        vscode.ConfigurationTarget.Global
      );
    }
    // autoCapture maps to enabled - skip separate save
    if (settings.capture.debounceMs !== undefined) {
      await config.update(
        SETTINGS.DEBOUNCE_MS,
        settings.capture.debounceMs,
        vscode.ConfigurationTarget.Global
      );
    }
    if (settings.capture.excludePatterns !== undefined) {
      await config.update(
        SETTINGS.EXCLUDE_PATTERNS,
        settings.capture.excludePatterns,
        vscode.ConfigurationTarget.Global
      );
    }
    if (settings.capture.maxFileSizeKb !== undefined) {
      await config.update(
        SETTINGS.MAX_FILE_SIZE,
        settings.capture.maxFileSizeKb,
        vscode.ConfigurationTarget.Global
      );
    }
  }

  // Embedding settings
  if (settings.embedding) {
    // First save all settings to config
    if (settings.embedding.provider !== undefined) {
      await config.update(
        SETTINGS.EMBEDDING_PROVIDER,
        settings.embedding.provider,
        vscode.ConfigurationTarget.Global
      );
    }
    if (settings.embedding.model !== undefined) {
      await config.update(
        SETTINGS.EMBEDDING_MODEL,
        settings.embedding.model,
        vscode.ConfigurationTarget.Global
      );
    }
    if (settings.embedding.ollamaUrl !== undefined) {
      await config.update(
        'embedding.ollamaEndpoint',
        settings.embedding.ollamaUrl,
        vscode.ConfigurationTarget.Global
      );
    }
    if (settings.embedding.openaiApiKey !== undefined) {
      await secrets.set('embedding.openaiApiKey', settings.embedding.openaiApiKey);
    }
    if ((settings.embedding as Record<string, unknown>).huggingfaceApiKey !== undefined) {
      await secrets.set(
        'embedding.huggingfaceApiKey',
        (settings.embedding as Record<string, unknown>).huggingfaceApiKey as string | undefined
      );
    }

    // Now update embedding service with full config including API key
    const embeddingConfig = getEmbeddingConfig();
    await embeddingService.updateConfig(embeddingConfig);
    // The backend may have changed (e.g. provider switch); rebuild if needed.
    await reindexIfBackendChanged();
  }

  // LLM settings
  if (settings.llm) {
    // First save all settings to config
    if (settings.llm.provider !== undefined) {
      await config.update(
        SETTINGS.LLM_PROVIDER,
        settings.llm.provider,
        vscode.ConfigurationTarget.Global
      );
    }
    if (settings.llm.model !== undefined) {
      await config.update(
        SETTINGS.LLM_MODEL,
        settings.llm.model,
        vscode.ConfigurationTarget.Global
      );
    }
    if (settings.llm.temperature !== undefined) {
      await config.update(
        'llm.temperature',
        settings.llm.temperature,
        vscode.ConfigurationTarget.Global
      );
    }
    if (settings.llm.maxTokens !== undefined) {
      await config.update(
        'llm.maxTokens',
        settings.llm.maxTokens,
        vscode.ConfigurationTarget.Global
      );
    }
    if (settings.llm.ollamaUrl !== undefined) {
      await config.update(
        'llm.ollamaEndpoint',
        settings.llm.ollamaUrl,
        vscode.ConfigurationTarget.Global
      );
    }
    if (settings.llm.openaiApiKey !== undefined) {
      await secrets.set('llm.openaiApiKey', settings.llm.openaiApiKey);
    }
    if (settings.llm.anthropicApiKey !== undefined) {
      await secrets.set('llm.anthropicApiKey', settings.llm.anthropicApiKey);
    }
    if ((settings.llm as Record<string, unknown>).googleApiKey !== undefined) {
      await secrets.set(
        'llm.googleApiKey',
        (settings.llm as Record<string, unknown>).googleApiKey as string | undefined
      );
    }

    // Now update LLM orchestrator with full config including API key
    // This ensures the provider is re-initialized with the correct API key
    // We need to wait for the configuration update to propagate
    // Using a small delay to ensure VS Code has updated the configuration
    await new Promise(resolve => setTimeout(resolve, 100));
    const llmConfig = getLLMConfig();
    llmOrchestrator.updateConfig(llmConfig);
  }

  // Storage settings - only save what's registered in package.json
  // Registered: storage.path, storage.maxSizeMB
  // Note: maxChanges, retentionDays, compressionEnabled are NOT registered
  // Skip saving unregistered storage settings

  // UI settings - only save what's registered in package.json
  // Registered: ui.theme, ui.compactMode, ui.showInlineHistory
  // Note: showLineNumbers, diffStyle are NOT registered
  if (settings.ui) {
    if (settings.ui.theme !== undefined) {
      await config.update('ui.theme', settings.ui.theme, vscode.ConfigurationTarget.Global);
    }
    if (settings.ui.compactMode !== undefined) {
      await config.update(
        'ui.compactMode',
        settings.ui.compactMode,
        vscode.ConfigurationTarget.Global
      );
    }
    // Skip showLineNumbers and diffStyle - not registered in package.json
  }

  // Wait for VS Code configuration to fully propagate
  await new Promise(resolve => setTimeout(resolve, 200));

  logger.info('Settings saved');
}

/**
 * Get embedding configuration from VS Code settings
 */
function getEmbeddingConfig(): EmbeddingConfig {
  const config = vscode.workspace.getConfiguration(EXTENSION_ID);
  const provider = config.get(SETTINGS.EMBEDDING_PROVIDER, 'local') as
    | 'local'
    | 'ollama'
    | 'openai'
    | 'huggingface';

  // Get the appropriate API key based on provider (only needed for cloud providers).
  // Keys live in encrypted SecretStorage, falling back to settings for safety.
  let apiKey: string | undefined;
  if (provider === 'huggingface') {
    apiKey = secrets.get('embedding.huggingfaceApiKey') ?? config.get('embedding.huggingfaceApiKey');
  } else if (provider === 'openai') {
    apiKey = secrets.get('embedding.openaiApiKey') ?? config.get('embedding.openaiApiKey');
  }
  // Ollama and the built-in local provider don't need an API key.

  const model = config.get(SETTINGS.EMBEDDING_MODEL, 'nomic-embed-text') as string;

  // Get dimensions from the EMBEDDING_MODELS constant based on provider/model.
  const providerModels = (EMBEDDING_MODELS as Record<string, Record<string, { dimensions: number }>>)[
    provider
  ];
  const modelConfig = providerModels?.[model];
  const dimensions =
    provider === 'local'
      ? LOCAL_EMBEDDING_DIMENSIONS
      : modelConfig?.dimensions || config.get('embedding.dimensions', 768);

  return {
    provider,
    model,
    dimensions,
    endpoint: config.get('embedding.ollamaEndpoint', 'http://localhost:11434'),
    apiKey,
    batchSize: config.get('embedding.batchSize', 32),
    maxTokens: config.get('embedding.maxTokens', 8192),
    // Built-in neural model weights are cached under the extension's storage dir.
    modelCacheDir: storagePath ? path.join(storagePath, 'models') : undefined,
  };
}

/**
 * If the embedding backend's signature changed since we last indexed (e.g. the
 * built-in provider upgraded from hashing to a neural model, or the user
 * switched providers), the stored vectors live in an incompatible space. Clear
 * them and reset embedding ids so the backlog is rebuilt with the new backend.
 *
 * Returns true if a rebuild was triggered.
 */
async function reindexIfBackendChanged(): Promise<boolean> {
  try {
    if (!embeddingService.isConfigured()) {
      return false;
    }

    const signature = embeddingService.getBackendSignature();
    const stored = metadataDb.getSetting('embedding.backend');

    if (!stored) {
      // First run with signature tracking — record it, nothing to rebuild.
      metadataDb.setSetting('embedding.backend', signature);
      return false;
    }

    if (stored === signature) {
      return false;
    }

    logger.info(`Embedding backend changed (${stored} -> ${signature}); rebuilding vector index`);
    try {
      await vectorStore.clear();
    } catch (error) {
      logger.warn('Failed to clear vector store during re-index', error as Error);
    }
    const cleared = metadataDb.clearEmbeddingIds(workspaceId);
    metadataDb.setSetting('embedding.backend', signature);
    logger.info(`Reset ${cleared} change(s) for re-embedding`);
    return true;
  } catch (error) {
    logger.warn('Embedding backend re-index check failed', error as Error);
    return false;
  }
}

/**
 * Get LLM configuration from VS Code settings
 */
function getLLMConfig(): LLMConfig {
  const config = vscode.workspace.getConfiguration(EXTENSION_ID);
  const provider = config.get(SETTINGS.LLM_PROVIDER, 'ollama') as
    | 'openai'
    | 'anthropic'
    | 'ollama'
    | 'google';

  // Get the appropriate API key based on provider (from encrypted secret
  // storage, falling back to settings).
  let apiKey: string | undefined;
  if (provider === 'openai') {
    apiKey = secrets.get('llm.openaiApiKey') ?? config.get('llm.openaiApiKey');
  } else if (provider === 'anthropic') {
    apiKey = secrets.get('llm.anthropicApiKey') ?? config.get('llm.anthropicApiKey');
  } else if (provider === 'google') {
    apiKey = secrets.get('llm.googleApiKey') ?? config.get('llm.googleApiKey');
  }
  // Ollama doesn't need an API key

  return {
    provider,
    model: config.get(SETTINGS.LLM_MODEL, 'llama3.1'),
    apiKey,
    endpoint: config.get('llm.ollamaEndpoint', 'http://localhost:11434'),
    temperature: config.get('llm.temperature', 0.3),
    maxTokens: config.get('llm.maxTokens', 4096),
    streaming: config.get('llm.streaming', true),
  };
}

/**
 * Get capture configuration from VS Code settings
 */
function getCaptureConfig(): CaptureConfig {
  const config = vscode.workspace.getConfiguration(EXTENSION_ID);

  return {
    enabled: config.get('capture.enabled', true),
    debounceMs: config.get(SETTINGS.DEBOUNCE_MS, 2000),
    maxHistoryDays: config.get('capture.maxHistoryDays', 90),
    excludePatterns: config.get(SETTINGS.EXCLUDE_PATTERNS, ['**/node_modules/**', '**/.git/**']),
    includePatterns: config.get('capture.includePatterns', []),
    maxFileSizeKB: config.get(SETTINGS.MAX_FILE_SIZE, 1024),
  };
}

/**
 * Convert database ChangeRecord to TimelineChange for webview
 */
function convertToTimelineChange(record: ChangeRecord): TimelineChange {
  return {
    id: record.id,
    timestamp: record.timestamp,
    filePath: record.filePath,
    fileName: record.filePath.split('/').pop() || record.filePath,
    language: record.language,
    changeType: record.eventType,
    linesAdded: record.linesAdded,
    linesRemoved: record.linesDeleted,
    summary: record.summary,
    symbols: record.symbols,
    branch: record.gitBranch,
    commitHash: record.gitCommit,
    sessionId: record.sessionId,
    tags: [],
  };
}

/**
 * Group changes by date for timeline display
 */
function groupChangesByDate(changes: TimelineChange[]): Record<string, TimelineChange[]> {
  const groups: Record<string, TimelineChange[]> = {};

  for (const change of changes) {
    const date = new Date(change.timestamp).toISOString().split('T')[0];
    if (!groups[date]) {
      groups[date] = [];
    }
    groups[date].push(change);
  }

  return groups;
}

/**
 * Export history to various formats
 */
function exportHistory(changes: ChangeRecord[], format: 'json' | 'markdown' | 'html'): string {
  switch (format) {
    case 'json':
      return JSON.stringify(changes, null, 2);

    case 'markdown': {
      let md = '# Code History Export\n\n';
      md += `Generated: ${new Date().toISOString()}\n\n`;
      md += `Total Changes: ${changes.length}\n\n`;
      md += '---\n\n';

      for (const change of changes) {
        md += `## ${change.filePath}\n`;
        md += `- **Time:** ${new Date(change.timestamp).toLocaleString()}\n`;
        md += `- **Type:** ${change.eventType}\n`;
        md += `- **Lines:** +${change.linesAdded}/-${change.linesDeleted}\n`;
        if (change.symbols.length > 0) {
          md += `- **Symbols:** ${change.symbols.join(', ')}\n`;
        }
        if (change.summary) {
          md += `- **Summary:** ${change.summary}\n`;
        }
        md += '\n```diff\n' + change.diff + '\n```\n\n---\n\n';
      }

      return md;
    }

    case 'html': {
      let html = '<!DOCTYPE html>\n<html>\n<head>\n';
      html += '<title>Code History Export</title>\n';
      html += '<style>body{font-family:system-ui;max-width:1200px;margin:0 auto;padding:20px}';
      html += '.change{border:1px solid #ccc;margin:10px 0;padding:10px;border-radius:4px}';
      html += '.diff{background:#f5f5f5;padding:10px;overflow-x:auto;font-family:monospace}';
      html += '.added{color:green}.deleted{color:red}</style>\n';
      html += '</head>\n<body>\n';
      html += `<h1>Code History Export</h1>\n`;
      html += `<p>Generated: ${new Date().toISOString()}</p>\n`;
      html += `<p>Total Changes: ${changes.length}</p>\n`;

      for (const change of changes) {
        html += '<div class="change">\n';
        html += `<h3>${escapeHtml(change.filePath)}</h3>\n`;
        html += `<p><strong>Time:</strong> ${new Date(change.timestamp).toLocaleString()}</p>\n`;
        html += `<p><strong>Type:</strong> ${change.eventType}</p>\n`;
        html += `<p><strong>Lines:</strong> +${change.linesAdded}/-${change.linesDeleted}</p>\n`;
        if (change.summary) {
          html += `<p><strong>Summary:</strong> ${escapeHtml(change.summary)}</p>\n`;
        }
        html += `<pre class="diff">${escapeHtml(change.diff)}</pre>\n`;
        html += '</div>\n';
      }

      html += '</body>\n</html>';
      return html;
    }
  }
}

/**
 * Escape HTML special characters
 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}
