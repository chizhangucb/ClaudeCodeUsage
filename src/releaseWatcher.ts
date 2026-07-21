import * as vscode from 'vscode';
import * as https from 'https';
import * as fs from 'fs';
import * as path from 'path';
import type { SettingsStore } from './settings';
import { isNewer } from './releaseVersion';

// ---------------------------------------------------------------------------
// ReleaseWatcher — two personal-fork features, kept in one self-contained file
// so a future `git rebase` onto upstream stays low-conflict (the only edits to
// existing files are the wire-in in extension.ts and a few appended settings).
//
//   1. Upstream release alerts: poll the UPSTREAM repo's latest release and,
//      when a new tag appears, show an in-editor notification with the release
//      summary + a "View release" link. Notify-only — the user decides whether
//      to incorporate it.
//
//   2. Private self-updater: poll the user's OWN fork's latest release and, when
//      it is newer than the installed version, download the attached .vsix and
//      install it (VS Code can't natively auto-update a hand-installed VSIX).
//
// User-facing strings are intentionally English literals here rather than routed
// through src/i18n.ts (8 languages) — keeps this feature isolated to one file.
// ---------------------------------------------------------------------------

interface ReleaseAsset {
  name: string;
  url: string; // browser_download_url
}

interface Release {
  tag: string;
  name: string;
  body: string;
  assets: ReleaseAsset[];
}

// globalState keys (share the extension's `ccu.` namespace).
const KEY_LAST_UPSTREAM = 'ccu.lastSeenUpstreamRelease';
const KEY_PENDING_UPDATE = 'ccu.pendingUpdateVersion';

// Hosts a release .vsix is allowed to download from — a GitHub asset URL 302s
// from api/github.com to the object CDN. Anything else is refused.
const ALLOWED_ASSET_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

export type SelfUpdateMode = 'auto' | 'notify' | 'silent';

export class ReleaseWatcher {
  private timer: NodeJS.Timeout | undefined;
  // Bumped on each start() so a stale timer chain (e.g. left by a reschedule)
  // stops instead of running alongside the new one — mirrors extension.ts's
  // refreshGen pattern.
  private gen = 0;
  // In-flight guard so overlapping checks (timer + manual command) don't both
  // kick off a download/install.
  private busy = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly settings: SettingsStore,
    private readonly log: vscode.OutputChannel
  ) {}

  /** Run an initial check shortly after activation, then reschedule on an
   * interval. Safe to call again — supersedes any prior schedule. */
  start(): void {
    const gen = ++this.gen;
    // Small delay so activation isn't blocked and the network settles.
    this.timer = setTimeout(() => this.tick(gen), 15_000);
  }

  dispose(): void {
    this.gen++;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private tick(gen: number): void {
    if (gen !== this.gen) {
      return;
    }
    void this.checkAll().finally(() => {
      if (gen !== this.gen) {
        return;
      }
      const hours = this.intervalHours();
      this.timer = setTimeout(() => this.tick(gen), hours * 60 * 60 * 1000);
    });
  }

  private intervalHours(): number {
    const h = Number(this.settings.get<number>('releaseCheckIntervalHours')) || 6;
    return Math.min(168, Math.max(1, h));
  }

  /** Both checks, guarded so only one runs at a time. */
  async checkAll(): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    try {
      if (this.settings.get<boolean>('upstreamWatch.enabled')) {
        await this.checkUpstream();
      }
      if (this.settings.get<boolean>('selfUpdate.enabled')) {
        await this.checkFork();
      }
    } finally {
      this.busy = false;
    }
  }

  // --- Feature 1: upstream release alerts --------------------------------

  /** Notify (once) when the upstream repo publishes a release newer than the
   * last one we told the user about. First run seeds the baseline silently so
   * the user isn't alerted about a release that predates installing this. */
  async checkUpstream(force = false): Promise<void> {
    const repo = this.upstreamRepo();
    const rel = await this.fetchLatestRelease(repo);
    if (!rel) {
      if (force) {
        void vscode.window.showInformationMessage(`No upstream release found for ${repo}.`);
      }
      return;
    }
    const last = this.context.globalState.get<string>(KEY_LAST_UPSTREAM);
    if (!force && last === rel.tag) {
      return; // already surfaced
    }
    // Seed baseline on first ever run — don't nag about the current latest.
    if (!force && last === undefined) {
      await this.context.globalState.update(KEY_LAST_UPSTREAM, rel.tag);
      this.log.appendLine(`[releaseWatcher] upstream baseline set to ${rel.tag}`);
      return;
    }
    await this.context.globalState.update(KEY_LAST_UPSTREAM, rel.tag);

    const summary = summarize(rel.body);
    const title = rel.name && rel.name !== rel.tag ? `${rel.tag} — ${rel.name}` : rel.tag;
    const view = 'View release';
    const pick = await vscode.window.showInformationMessage(
      `Upstream Claude Code Usage ${title} was released.${summary ? `\n${summary}` : ''}`,
      view,
      'Dismiss'
    );
    if (pick === view) {
      void vscode.env.openExternal(
        vscode.Uri.parse(`https://github.com/${repo}/releases/tag/${encodeURIComponent(rel.tag)}`)
      );
    }
  }

  // --- Feature 2: private self-updater -----------------------------------

  /** Install a newer release of THIS extension from the user's own fork. */
  async checkFork(force = false): Promise<void> {
    const repo = this.forkRepo();
    const installed = this.installedVersion();
    const rel = await this.fetchLatestRelease(repo);
    if (!rel) {
      if (force) {
        void vscode.window.showInformationMessage(`No release found on ${repo}.`);
      }
      return;
    }
    if (!isNewer(rel.tag, installed)) {
      if (force) {
        void vscode.window.showInformationMessage(
          `Already on the latest version (${installed}); ${repo} latest is ${rel.tag}.`
        );
      }
      return;
    }
    // Don't re-install a version we've already staged and are waiting to reload.
    const pending = this.context.globalState.get<string>(KEY_PENDING_UPDATE);
    if (!force && pending && !isNewer(rel.tag, pending.replace(/^v/i, ''))) {
      return;
    }

    const asset = rel.assets.find((a) => a.name.toLowerCase().endsWith('.vsix'));
    if (!asset) {
      this.log.appendLine(`[releaseWatcher] fork release ${rel.tag} has no .vsix asset`);
      if (force) {
        void vscode.window.showWarningMessage(`Release ${rel.tag} has no .vsix asset attached.`);
      }
      return;
    }
    if (!this.assetHostAllowed(asset.url)) {
      this.log.appendLine(`[releaseWatcher] refusing asset from disallowed host: ${asset.url}`);
      return;
    }

    const mode = this.mode();
    if (mode === 'notify' && !force) {
      const install = 'Install';
      const pick = await vscode.window.showInformationMessage(
        `Claude Code Usage ${rel.tag} is available from your fork.`,
        install,
        'Later'
      );
      if (pick !== install) {
        return;
      }
    }

    await this.downloadInstallReload(rel, asset, mode, force);
  }

  private async downloadInstallReload(
    rel: Release,
    asset: ReleaseAsset,
    mode: SelfUpdateMode,
    force: boolean
  ): Promise<void> {
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Updating Claude Code Usage to ${rel.tag}…` },
        async () => {
          const buf = await this.httpGetBuffer(asset.url);
          if (!buf.length) {
            throw new Error('empty download');
          }
          const dir = this.context.globalStorageUri.fsPath;
          fs.mkdirSync(dir, { recursive: true });
          const vsixPath = path.join(dir, `update-${rel.tag}.vsix`);
          fs.writeFileSync(vsixPath, buf);
          await vscode.commands.executeCommand(
            'workbench.extensions.installExtension',
            vscode.Uri.file(vsixPath)
          );
          try {
            fs.unlinkSync(vsixPath);
          } catch {
            /* best-effort cleanup */
          }
        }
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.appendLine(`[releaseWatcher] self-update failed: ${msg}`);
      if (force) {
        void vscode.window.showErrorMessage(`Update to ${rel.tag} failed: ${msg}`);
      }
      return;
    }

    // Remember what we just staged so the next tick doesn't reinstall before the
    // window reloads (the installed packageJSON.version only updates on reload).
    await this.context.globalState.update(KEY_PENDING_UPDATE, rel.tag);

    if (mode === 'silent' && !force) {
      await vscode.commands.executeCommand('workbench.action.reloadWindow');
      return;
    }
    const reload = 'Reload';
    const pick = await vscode.window.showInformationMessage(
      `Updated Claude Code Usage to ${rel.tag}. Reload to apply.`,
      reload
    );
    if (pick === reload) {
      await vscode.commands.executeCommand('workbench.action.reloadWindow');
    }
  }

  // --- shared helpers ----------------------------------------------------

  /** GET the latest full (non-draft, non-prerelease) release for a repo. */
  private async fetchLatestRelease(repo: string): Promise<Release | null> {
    const url = `https://api.github.com/repos/${repo}/releases/latest`;
    try {
      const buf = await this.httpGetBuffer(url);
      const json = JSON.parse(buf.toString('utf8'));
      if (!json || typeof json.tag_name !== 'string') {
        return null; // 404 (no releases) or unexpected shape
      }
      const assets: ReleaseAsset[] = Array.isArray(json.assets)
        ? json.assets
            .filter((a: any) => a && typeof a.browser_download_url === 'string')
            .map((a: any) => ({ name: String(a.name || ''), url: String(a.browser_download_url) }))
        : [];
      return {
        tag: json.tag_name,
        name: typeof json.name === 'string' ? json.name : '',
        body: typeof json.body === 'string' ? json.body : '',
        assets,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.appendLine(`[releaseWatcher] fetch ${repo} failed: ${msg}`);
      return null;
    }
  }

  /** Minimal GET over https returning a Buffer; follows redirects (GitHub asset
   * URLs 302 to a CDN host), dropping the (unused here) token on redirect. Sets
   * the User-Agent GitHub's API requires. Mirrors webview.ts's httpsGet. */
  private httpGetBuffer(url: string, hops = 0): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const req = https.get(
        url,
        {
          headers: {
            'User-Agent': 'ClaudeCodeUsage-VSCode',
            Accept: 'application/vnd.github+json',
          },
          timeout: 20000,
        },
        (res) => {
          const status = res.statusCode || 0;
          const loc = res.headers.location;
          if (status >= 300 && status < 400 && loc && hops < 4) {
            res.resume(); // drain
            const next = new URL(loc, url).toString();
            this.httpGetBuffer(next, hops + 1).then(resolve, reject);
            return;
          }
          if (status < 200 || status >= 300) {
            res.resume();
            reject(new Error(`HTTP ${status}`));
            return;
          }
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c as Buffer));
          res.on('end', () => resolve(Buffer.concat(chunks)));
        }
      );
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error('request timed out')));
    });
  }

  private assetHostAllowed(url: string): boolean {
    try {
      return ALLOWED_ASSET_HOSTS.has(new URL(url).hostname);
    } catch {
      return false;
    }
  }

  private installedVersion(): string {
    return String(this.context.extension?.packageJSON?.version || '0.0.0');
  }

  private upstreamRepo(): string {
    return this.settings.get<string>('upstream.repo') || 'ClaudeCodeUsage/ClaudeCodeUsage';
  }

  private forkRepo(): string {
    return this.settings.get<string>('selfUpdate.repo') || 'chizhangucb/ClaudeCodeUsage';
  }

  private mode(): SelfUpdateMode {
    const m = this.settings.get<string>('selfUpdate.mode');
    return m === 'notify' || m === 'silent' ? m : 'auto';
  }
}

/** First meaningful line(s) of a release body, trimmed for a toast. */
function summarize(body: string): string {
  if (!body) {
    return '';
  }
  const text = body
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^#{1,6}\s/.test(l)) // drop markdown headers
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > 200 ? `${text.slice(0, 197)}…` : text;
}
