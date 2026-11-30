import type * as ProviderHost from "@ankielcode/provider-core/server/ProviderHost";
import { ProjectId } from "@ankielcode/contracts";
import * as NodeSqliteClient from "@ankielcode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSettings from "../serverSettings.ts";

type ProviderProjects = NonNullable<ProviderHost.ProviderHost["Service"]["projects"]>;

/**
 * Provider sessions and workspace scans know only their folder. A thread runs in its project's
 * folder or in its own worktree, so both are matched with the worktree filter's loose comparison.
 */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  return {
    idForCwd: Effect.fn("ProviderProjects.idForCwd")(
      function* (cwd: string) {
        const rows = yield* sql<{ readonly projectId: string | null }>`
          SELECT project_id AS "projectId" FROM projection_projects
          WHERE deleted_at IS NULL
            AND lower(rtrim(replace(trim(workspace_root), '\\', '/'), '/'))
              = lower(rtrim(replace(trim(${cwd}), '\\', '/'), '/'))
          UNION ALL
          SELECT project_id AS "projectId"
          FROM orchestration_v2_projection_threads
          WHERE CASE WHEN json_valid(payload_json)
              THEN lower(rtrim(replace(trim(json_extract(payload_json, '$.worktreePath')), '\\', '/'), '/'))
            END = lower(rtrim(replace(trim(${cwd}), '\\', '/'), '/'))
          LIMIT 1
        `.pipe(NodeSqliteClient.readOnly);
        const projectId = rows[0]?.projectId;
        return typeof projectId === "string" && projectId.length > 0
          ? ProjectId.make(projectId)
          : null;
      },
      (effect) => Effect.orElseSucceed(effect, () => null),
    ),
    setProviderProjectTrust: Effect.fn("ProviderProjects.setProviderProjectTrust")(
      function* (projectId, instanceId, trust) {
        // A patch replaces the project's whole entry, so its other overrides are carried over.
        const current = (yield* serverSettings.getSettings).projectSettingsOverrides[projectId];
        yield* serverSettings.updateSettings({
          projectSettingsOverrides: {
            [projectId]: {
              ...current,
              providerInstances: {
                ...current?.providerInstances,
                [instanceId]: { ...current?.providerInstances?.[instanceId], projectTrust: trust },
              },
            },
          },
        });
      },
    ),
  } satisfies ProviderProjects;
});
