/**
 * Inline history CodeLens provider.
 *
 * Adds unobtrusive CodeLenses above a file and its functions/classes:
 *   "⟲ N changes in history"   (top of file → opens the file's timeline)
 *   "⟲ k versions"             (above a symbol → opens that symbol's history)
 *
 * Gated by the `codeHistorian.ui.showInlineHistory` setting.
 */

import * as vscode from 'vscode';
import { MetadataDatabase } from '../database/metadata';
import { EXTENSION_ID } from '../constants';
import { getRelativePath } from '../utils';
import { logger } from '../utils/logger';

export class HistoryCodeLensProvider implements vscode.CodeLensProvider {
  private _onDidChangeCodeLenses = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this._onDidChangeCodeLenses.event;

  constructor(
    private readonly database: MetadataDatabase,
    private readonly workspaceId: string,
    private readonly workspaceRoot: string
  ) {}

  /** Ask VS Code to re-query lenses (e.g. after new changes are captured). */
  refresh(): void {
    this._onDidChangeCodeLenses.fire();
  }

  async provideCodeLenses(
    document: vscode.TextDocument,
    token: vscode.CancellationToken
  ): Promise<vscode.CodeLens[]> {
    if (document.uri.scheme !== 'file') {
      return [];
    }

    const config = vscode.workspace.getConfiguration(EXTENSION_ID);
    if (!config.get<boolean>('ui.showInlineHistory', true)) {
      return [];
    }

    const relativePath = getRelativePath(document.uri.fsPath, this.workspaceRoot);

    let changes;
    try {
      changes = this.database.getChangesForFile(this.workspaceId, relativePath, 500);
    } catch (error) {
      logger.debug(`CodeLens lookup failed for ${relativePath}: ${String(error)}`);
      return [];
    }

    if (changes.length === 0) {
      return [];
    }

    const lenses: vscode.CodeLens[] = [];

    // File-level lens at the top of the document.
    lenses.push(
      new vscode.CodeLens(new vscode.Range(0, 0, 0, 0), {
        title: `$(history) ${changes.length} change${changes.length === 1 ? '' : 's'} in history`,
        command: 'codeHistorian.showFileHistory',
        arguments: [document.uri],
      })
    );

    // Per-symbol lenses. Count changes mentioning each symbol name.
    const counts = new Map<string, number>();
    for (const change of changes) {
      for (const symbol of change.symbols) {
        counts.set(symbol, (counts.get(symbol) ?? 0) + 1);
      }
    }

    if (counts.size > 0 && !token.isCancellationRequested) {
      try {
        const docSymbols = await vscode.commands.executeCommand<
          Array<vscode.DocumentSymbol | vscode.SymbolInformation>
        >('vscode.executeDocumentSymbolProvider', document.uri);

        const keepKinds = new Set<vscode.SymbolKind>([
          vscode.SymbolKind.Function,
          vscode.SymbolKind.Method,
          vscode.SymbolKind.Class,
          vscode.SymbolKind.Interface,
          vscode.SymbolKind.Struct,
        ]);

        const visit = (sym: vscode.DocumentSymbol | vscode.SymbolInformation): void => {
          const range =
            'range' in sym ? sym.range : (sym as vscode.SymbolInformation).location.range;
          const count = counts.get(sym.name);
          if (count && keepKinds.has(sym.kind)) {
            lenses.push(
              new vscode.CodeLens(range, {
                title: `$(history) ${count} version${count === 1 ? '' : 's'}`,
                command: 'codeHistorian.showSymbolHistory',
                arguments: [sym.name],
              })
            );
          }
          if ('children' in sym && sym.children) {
            for (const child of sym.children) {
              visit(child);
            }
          }
        };

        if (docSymbols) {
          for (const sym of docSymbols) {
            visit(sym);
          }
        }
      } catch (error) {
        logger.debug(`CodeLens symbol resolution failed: ${String(error)}`);
      }
    }

    return lenses;
  }

  dispose(): void {
    this._onDidChangeCodeLenses.dispose();
  }
}
