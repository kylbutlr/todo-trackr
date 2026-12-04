import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  stores: new Map<string, Map<string, unknown>>(),
  sql: vi.fn(),
  save: vi.fn(),
  record: vi.fn(),
  checkpoint: vi.fn(),
  syncShortcut: vi.fn(),
  archiveFailure: false,
}));

vi.mock("@netlify/blobs", () => ({
  getStore: ({ name }: { name: string }) => {
    const entries = mock.stores.get(name) ?? new Map<string, unknown>();
    mock.stores.set(name, entries);
    return {
      list: async function* () { yield { blobs: [...entries.keys()].map(key => ({ key })) }; },
      get: async (key: string) => entries.get(key) ?? null,
      getWithMetadata: async (key: string) => entries.has(key) ? { data: entries.get(key), etag: "test" } : null,
      setJSON: async (key: string, data: unknown, options: { onlyIfNew?: boolean } = {}) => {
        if (name === "todo-work-inbox-quarantine-v1" && mock.archiveFailure) throw new Error("archive unavailable");
        if (options.onlyIfNew && entries.has(key)) return { modified: false };
        entries.set(key, data);
        return { modified: true, etag: "test" };
      },
      delete: async (key: string) => { entries.delete(key); },
    };
  },
}));
vi.mock("../netlify/functions/lib/database.js", () => ({ database: () => mock.sql }));
vi.mock("../netlify/functions/lib/auth.js", () => ({ requireSession: async () => undefined }));
vi.mock("../netlify/functions/lib/work-switch.js", () => ({
  automaticWorkAllowed: async () => true,
  workPermission: async () => ({ configured: true, state: "active", revision: 1, leaseSeconds: 60 }),
}));
vi.mock("../netlify/functions/lib/automation/shortcut-sync.js", () => ({ runAutomaticShortcutSync: mock.syncShortcut }));
vi.mock("../netlify/functions/lib/automation/granola-repository.js", () => ({
  queueGranolaActionsForReview: vi.fn(),
  saveGranolaReviewCandidates: mock.save,
  recordGranolaReviewRun: mock.record,
  granolaScheduledUpdatedAfter: mock.checkpoint,
}));

import repair from "../netlify/functions/granola-repair.mjs";
import resume from "../netlify/functions/work-resume.mjs";
import { clientWorkPermission } from "../netlify/functions/lib/work-resume.js";
import { workInbox } from "../netlify/functions/lib/work-inbox.js";

const timestamp = "2026-11-29T18:00:00Z";
const inboxName = "todo-work-inbox-v1";
const archiveName = "todo-work-inbox-quarantine-v1";
const resumeRequest = new Request("https://example.test/api/work-resume", { method: "POST" });
const repairRequest = new Request("https://example.test/.netlify/functions/granola-repair", {
  method: "POST",
  headers: { "x-todo-trackr-sync-secret": "test-secret" },
});

function entry(id: string) {
  return {
    provider: "granola",
    body: JSON.stringify({ event_id: `evt_${id}`, note_id: id, event_type: "note.edited", occurred_at: timestamp }),
    receivedAt: timestamp,
  };
}

function mockGranola(status: number) {
  const fetcher = vi.fn(async (input: URL | string) => {
    const path = new URL(input).pathname;
    if (path === "/v1/notes") return Response.json({ notes: [{ id: "backfill", updated_at: timestamp }], hasMore: false, cursor: null });
    const id = path.split("/").at(-1);
    if (id === "missing") return new Response(null, { status });
    return Response.json({
      id, title: "Meeting", updated_at: timestamp,
      web_url: `https://example.test/notes/${id}`, summary_markdown: "## Next Steps\n- Kyle: Send the recap.",
    });
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

beforeEach(async () => {
  vi.resetAllMocks();
  mock.stores.clear();
  mock.archiveFailure = false;
  mock.sql.mockResolvedValue([{ id: "claim" }]);
  mock.save.mockResolvedValue(1);
  mock.checkpoint.mockResolvedValue(timestamp);
  vi.stubEnv("APP_SWITCHR_URL", "https://example.test");
  vi.stubEnv("GRANOLA_API_KEY", "test-key");
  vi.stubEnv("GRANOLA_WEBHOOK_SECRET", "test-secret");
  await workInbox().setJSON("granola/01", entry("missing"));
  await workInbox().setJSON("granola/02", entry("healthy"));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("archives a missing note and resumes later work without retrying the archived receipt", async () => {
  const fetcher = mockGranola(404);
  await resume(resumeRequest);
  expect(mock.stores.get(inboxName)?.size).toBe(0);
  expect(mock.stores.get(archiveName)?.get("granola/01")).toMatchObject({
    entry: entry("missing"),
    reason: "Granola returned HTTP 404 while loading note missing.",
  });
  expect(mock.sql.mock.calls.some(([, status, reason, id]) =>
    status === "failed" && typeof reason === "string" && reason.includes("HTTP 404") && id === "granola:evt_missing")).toBe(true);
  expect(mock.save).toHaveBeenCalledWith("healthy", expect.any(Array));
  expect(mock.syncShortcut).toHaveBeenCalledOnce();
  expect((await clientWorkPermission()).catchUpPending).toBe(false);
  await resume(resumeRequest);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("runs the real scheduled backfill after quarantine", async () => {
  mockGranola(404);
  await repair(repairRequest);
  expect(mock.save.mock.calls.map(([id]) => id)).toEqual(["healthy", "backfill"]);
  expect(mock.record).toHaveBeenCalledWith("scheduled", "succeeded", expect.objectContaining({ notes: 1 }));
});

it.each([401, 403, 429, 503])("leaves HTTP %s visible for retry instead of quarantining it", async status => {
  mockGranola(status);
  await expect(repair(repairRequest)).rejects.toThrow(`HTTP ${status}`);
  expect(mock.stores.get(inboxName)?.size).toBe(2);
  expect(mock.stores.has(archiveName)).toBe(false);
  expect(mock.save).not.toHaveBeenCalled();
  expect(mock.checkpoint).not.toHaveBeenCalled();
});

it("does not delete the active receipt if archival fails", async () => {
  mockGranola(404);
  mock.archiveFailure = true;
  await expect(resume(resumeRequest)).rejects.toThrow("archive unavailable");
  expect(mock.stores.get(inboxName)?.get("granola/01")).toEqual(entry("missing"));
});
