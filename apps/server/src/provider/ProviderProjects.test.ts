import { assert, it } from "@effect/vitest";
import { ProjectId, ProviderInstanceId } from "@ankielcode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderProjects from "./ProviderProjects.ts";

const PROJECT = ProjectId.make("project-1");
const at = "2026-03-24T00:00:00.000Z";

it.layer(
  Layer.mergeAll(SqlitePersistence.layerMemory, ServerSettings.ServerSettingsService.layerTest()),
)("ProviderProjects", (it) => {
  it.effect(
    "finds a project from its folder or a thread's worktree, and keeps other overrides",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* sql`INSERT INTO projection_projects ${sql.insert({
          project_id: PROJECT,
          title: "Project",
          workspace_root: "/work/project",
          scripts_json: "[]",
          created_at: at,
          updated_at: at,
          deleted_at: null,
        })}`;
        yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
          thread_id: "thread-1",
          project_id: PROJECT,
          title: "Thread",
          default_provider: "pi",
          runtime_mode: "full-access",
          interaction_mode: "default",
          created_at: at,
          updated_at: at,
          payload_json: JSON.stringify({ worktreePath: "/work/.worktrees/feature/" }),
        })}`;
        const projects = yield* ProviderProjects.make;
        assert.strictEqual(yield* projects.idForCwd("/work/project"), PROJECT);
        assert.strictEqual(yield* projects.idForCwd("/work/.worktrees/feature"), PROJECT);
        assert.isNull(yield* projects.idForCwd("/work/elsewhere"));

        const pi = ProviderInstanceId.make("pi");
        yield* settings.updateSettings({
          projectSettingsOverrides: {
            [PROJECT]: { defaultAutoPull: true, providerInstances: { [pi]: { enabled: false } } },
          },
        });
        yield* projects.setProviderProjectTrust(PROJECT, pi, "trusted");
        assert.deepStrictEqual((yield* settings.getSettings).projectSettingsOverrides[PROJECT], {
          defaultAutoPull: true,
          providerInstances: { [pi]: { enabled: false, projectTrust: "trusted" } },
        });
      }),
  );
});
