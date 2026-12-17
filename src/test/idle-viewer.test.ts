import * as assert from "assert";
import * as child_process from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vm from "vm";
import * as vscode from "vscode";
import { activeViewerForTests, setWindowFocusForTests } from "../extension";

// Drives the real viewer command: opens a trace, hides the tab and expects the
// extension to stop the server once it sits idle. Runs against the real
// dftracer_server when DFTRACER_SERVER_PATH is set, else stub-server.mjs.
const STUB = path.join(__dirname, "..", "..", "src", "test", "stub-server.mjs");
const SERVER = process.env.DFTRACER_SERVER_PATH || STUB;
const IDLE_MIN = 0.03;
const IDLE_MS = IDLE_MIN * 60_000;

const config = () => vscode.workspace.getConfiguration("dftracer.viewer");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function serverPids(traceDir: string): string[] {
  const out = child_process.execFileSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" });
  return out
    .split("\n")
    .filter((l) => l.includes(` ${traceDir} -p `))
    .map((l) => l.trim().split(/\s+/)[0]);
}

function serverRunning(traceDir: string): boolean {
  return serverPids(traceDir).length > 0;
}

// Runs the page's own script against its buttons and returns what a click on
// the button labelled `label` posts to the extension.
function clickButton(html: string, label: string): { type: string }[] {
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
  assert.ok(script, "page has no script");
  const buttons = [
    ...html.matchAll(/<button[^>]*data-act="([^"]+)"[^>]*>\s*([^<]*?)\s*<\/button>/g),
  ].map((m) => ({ act: m[1], text: m[2], handlers: [] as (() => void)[] }));
  const posted: { type: string }[] = [];
  vm.runInNewContext(script, {
    acquireVsCodeApi: () => ({ postMessage: (m: { type: string }) => posted.push(m) }),
    document: {
      getElementById: () => null,
      querySelectorAll: () =>
        buttons.map((b) => ({
          getAttribute: () => b.act,
          addEventListener: (_event: string, fn: () => void) => b.handlers.push(fn),
        })),
    },
  });
  const target = buttons.find((b) => b.text === label);
  assert.ok(target, `page has no "${label}" button`);
  target.handlers.forEach((h) => h());
  return posted;
}

async function waitFor(cond: () => boolean, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(100);
  }
  return cond();
}

(process.platform === "win32" ? suite.skip : suite)("Idle server shutdown", function () {
  this.timeout(60000);

  const keys = ["serverPath", "serverIdleTimeoutMin", "serverAutoShutdown"];
  const saved = new Map<string, unknown>();
  let traceDir: string;

  suiteSetup(async () => {
    for (const k of keys) saved.set(k, config().inspect(k)?.globalValue);
    await config().update("serverPath", SERVER, vscode.ConfigurationTarget.Global);
    await config().update("serverIdleTimeoutMin", IDLE_MIN, vscode.ConfigurationTarget.Global);
    await config().update("serverAutoShutdown", "0", vscode.ConfigurationTarget.Global);
    process.env.DFT_STUB_BUSY_MS = "0";
  });

  suiteTeardown(async () => {
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    for (const k of keys) {
      await config().update(k, saved.get(k), vscode.ConfigurationTarget.Global);
    }
    delete process.env.DFT_STUB_BUSY_MS;
  });

  setup(async () => {
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "dft-idle-viewer-"));
  });

  teardown(() => {
    setWindowFocusForTests();
    fs.rmSync(traceDir, { recursive: true, force: true });
  });

  async function openViewer(): Promise<void> {
    await vscode.commands.executeCommand("dftracer.viewer.viewTrace", vscode.Uri.file(traceDir));
    assert.ok(await waitFor(() => serverRunning(traceDir), 20000), "server did not start");
  }

  test("a visible viewer in a focused window keeps its server", async () => {
    setWindowFocusForTests(() => true);
    await openViewer();
    await sleep(IDLE_MS * 2);
    assert.ok(serverRunning(traceDir), "server stopped while the viewer was active");
  });

  test("a hidden viewer loses its server after the idle timeout", async () => {
    setWindowFocusForTests(() => true);
    await openViewer();

    // A text editor in the same group hides the viewer tab.
    const doc = await vscode.workspace.openTextDocument({ content: "" });
    await vscode.window.showTextDocument(doc, vscode.ViewColumn.Active);

    assert.ok(
      await waitFor(() => !serverRunning(traceDir), IDLE_MS + 10000),
      "server was still running after the idle timeout",
    );
  });

  test("a visible viewer in an unfocused window loses its server", async () => {
    setWindowFocusForTests(() => false);
    await openViewer();
    assert.ok(
      await waitFor(() => !serverRunning(traceDir), IDLE_MS + 10000),
      "server was still running after the idle timeout",
    );
  });

  test("the Restart server button brings the server back", async () => {
    setWindowFocusForTests(() => false);
    await openViewer();
    assert.ok(
      await waitFor(() => !serverRunning(traceDir), IDLE_MS + 10000),
      "server was still running after the idle timeout",
    );

    const viewer = activeViewerForTests();
    assert.ok(viewer, "no active viewer");
    const posted = clickButton(viewer.html(), "Restart server");
    assert.strictEqual(posted.length, 1, "click should post one message");

    setWindowFocusForTests(() => true);
    await viewer.send(posted[0]);
    assert.ok(await waitFor(() => serverRunning(traceDir), 20000), "server did not restart");
    await sleep(IDLE_MS * 2);
    assert.ok(serverRunning(traceDir), "restarted server stopped while the viewer was active");
    assert.ok(!viewer.html().includes("Restart server"), "idle screen is still shown");
  });

  test("regaining focus before the timeout keeps the server", async () => {
    setWindowFocusForTests(() => false);
    await openViewer();
    setWindowFocusForTests(() => true);
    await sleep(IDLE_MS * 2);
    assert.ok(serverRunning(traceDir), "server stopped after focus returned");
  });
});

// A server that is still starting is shared by every viewer of the trace, so
// Cancel or close in one viewer must leave it running for the others.
(process.platform === "win32" ? suite.skip : suite)("Cancel and close during startup", function () {
  this.timeout(60000);

  const keys = ["serverPath", "serverAutoShutdown"];
  const saved = new Map<string, unknown>();
  let traceDir: string;

  suiteSetup(async () => {
    for (const k of keys) saved.set(k, config().inspect(k)?.globalValue);
    await config().update("serverPath", STUB, vscode.ConfigurationTarget.Global);
    await config().update("serverAutoShutdown", "0", vscode.ConfigurationTarget.Global);
    process.env.DFT_STUB_BUSY_MS = "6000";
  });

  suiteTeardown(async () => {
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    for (const k of keys) {
      await config().update(k, saved.get(k), vscode.ConfigurationTarget.Global);
    }
    delete process.env.DFT_STUB_BUSY_MS;
  });

  setup(async () => {
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "dft-cancel-viewer-"));
  });

  teardown(async () => {
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    fs.rmSync(traceDir, { recursive: true, force: true });
  });

  async function openViewer() {
    await vscode.commands.executeCommand("dftracer.viewer.viewTrace", vscode.Uri.file(traceDir));
    const viewer = activeViewerForTests();
    assert.ok(viewer, "no viewer opened");
    return viewer;
  }

  test("Cancel in one viewer keeps the server for the other", async () => {
    const first = await openViewer();
    assert.ok(await waitFor(() => serverRunning(traceDir), 20000), "server did not start");
    const pids = serverPids(traceDir);
    const second = await openViewer();
    await first.send({ type: "cancelLoad" });
    assert.ok(
      await waitFor(() => first.html().includes("startup cancelled"), 2000),
      "the cancelled viewer should stop waiting at once",
    );
    assert.ok(
      await waitFor(() => second.html().includes(">stub<"), 20000),
      "the other viewer should still load the trace",
    );
    assert.deepStrictEqual(
      serverPids(traceDir),
      pids,
      "the shared server should be the same process",
    );
  });

  test("Cancel in the only viewer stops the server", async () => {
    const only = await openViewer();
    assert.ok(await waitFor(() => serverRunning(traceDir), 20000), "server did not start");
    await only.send({ type: "cancelLoad" });
    assert.ok(await waitFor(() => !serverRunning(traceDir), 3000), "server kept running");
  });

  test("closing the only viewer during startup stops the server", async () => {
    await openViewer();
    assert.ok(await waitFor(() => serverRunning(traceDir), 20000), "server did not start");
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    assert.ok(
      await waitFor(() => !serverRunning(traceDir), 3000),
      "server kept starting after its only viewer closed",
    );
  });

  test("Retry during startup loads the trace in the same tab", async () => {
    const viewer = await openViewer();
    assert.ok(await waitFor(() => serverRunning(traceDir), 20000), "server did not start");
    const old = serverPids(traceDir);
    await viewer.send({ type: "retry" });
    assert.ok(
      await waitFor(() => viewer.html().includes(">stub<"), 20000),
      "the tab should load the trace after a retry",
    );
    // Retry releases the only reference, so the old server stops and a new
    // one serves the page.
    const now = serverPids(traceDir);
    assert.strictEqual(now.length, 1, `expected one server, found ${now.length}`);
    assert.ok(!old.includes(now[0]), "Retry did not start a new server");
  });

  test("an unfocused window does not stop a trace that is still loading", async () => {
    const before = config().inspect("serverIdleTimeoutMin")?.globalValue;
    await config().update("serverIdleTimeoutMin", IDLE_MIN, vscode.ConfigurationTarget.Global);
    try {
      setWindowFocusForTests(() => false);
      const viewer = await openViewer();
      assert.ok(await waitFor(() => serverRunning(traceDir), 20000), "server did not start");
      setWindowFocusForTests(() => false);
      await sleep(IDLE_MS * 2);
      assert.ok(serverRunning(traceDir), "the idle timer stopped a trace that was loading");
      assert.ok(
        await waitFor(() => viewer.html().includes(">stub<"), 20000),
        "the trace should load",
      );
    } finally {
      setWindowFocusForTests();
      await config().update("serverIdleTimeoutMin", before, vscode.ConfigurationTarget.Global);
    }
  });
});
