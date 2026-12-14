// Validation harness (activated by a tiny stub extension the Phase 4 validation launcher loads next to OpenFile; NOT part of
// the normal runner: it is not a *.test.js file). It runs inside an editor's extension host and exposes a tiny token-protected
// HTTP command server on 127.0.0.1, so a plain Node process (validation-launch.ts) can drive the editor:
//   POST /cmd   {id, args}   -> vscode.commands.executeCommand
//   POST /eval  {code}       -> async function body with (vscode, require); returns JSON
//   POST /shutdown           -> resolves run(), the editor exits
// The registry file <registry>/<pid>.json tells the launcher where to connect. Several windows of one editor
// each run their own harness (one registry file per extension host).
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import * as vscode from 'vscode';

const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (...a: string[]) => (...a: unknown[]) => Promise<unknown>;

function registryDir(): string | undefined {
  if (process.env.OPENFILE_VAL_REG) return process.env.OPENFILE_VAL_REG;
  const f = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  return f ? path.join(path.dirname(f), 'reg') : undefined;
}

function json(v: unknown): string {
  return JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? String(x) : x === undefined ? null : x));
}

export function run(): Promise<void> {
  // "The panel is already open when OpenFile starts" (first-run test): the view container command exists before activation.
  if (process.env.OPENFILE_VAL_OPEN_PANEL === '1') void Promise.resolve(vscode.commands.executeCommand('workbench.view.extension.openfile')).then(undefined, () => undefined);
  return new Promise<void>((resolve) => {
    const token = crypto.randomBytes(16).toString('hex');
    const server = http.createServer((req, res) => {
      if (req.headers['x-token'] !== token) {
        res.statusCode = 403;
        res.end('no');
        return;
      }
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString('utf8')));
      req.on('end', () => {
        void (async () => {
          try {
            const msg = body ? (JSON.parse(body) as { id?: string; args?: unknown[]; code?: string }) : {};
            let out: unknown;
            if (req.url === '/cmd') out = await vscode.commands.executeCommand(String(msg.id), ...(msg.args ?? []));
            else if (req.url === '/eval') out = await new AsyncFunction('vscode', 'require', String(msg.code))(vscode, require);
            else if (req.url === '/shutdown') {
              res.end(json({ ok: true }));
              setTimeout(() => {
                server.close();
                resolve();
                void Promise.resolve(vscode.commands.executeCommand('workbench.action.quit')).then(undefined, () => undefined);
              }, 50);
              return;
            } else out = undefined;
            res.setHeader('content-type', 'application/json');
            res.end(json({ ok: true, value: out }));
          } catch (e) {
            res.setHeader('content-type', 'application/json');
            res.end(json({ ok: false, error: e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e) }));
          }
        })();
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      const write = (dir: string): void => {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, port, token, folder: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null }));
      };
      const dir = registryDir();
      if (dir) return write(dir);
      // The workspace folder may not be known yet.
      const t = setInterval(() => {
        const d = registryDir();
        if (d) {
          clearInterval(t);
          write(d);
        }
      }, 100);
    });
  });
}
