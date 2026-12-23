// The schemas of the tools of `pigeon mcp`: their arguments, checked before
// anything is looked at, and the results that they describe to a client.
import * as z from 'zod/v4';

export const SCHEMA_VERSION = 1;
export const MAX_SELECTED = 1000;

const MAX_NAME = 1024;
export const MAX_PATH = 4096;
// The largest result, in bytes.
export const MAX_RESULT_SIZE = 256 * 1024;

// Text without a null character, which no path and no name can hold.
const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[^\u0000]*$/, 'has a null character');

// A name that list_targets gave, whatever it holds: it is only compared with
// those of the targets, and is never longer than a result.
const given = z.string().max(MAX_RESULT_SIZE);

const workspace = text(MAX_NAME).describe('The identifier of a workspace, as list_targets gives it. Never a path.');
const target = {
  workspace,
  context: given
    .optional()
    .describe('The context of the target, exactly as list_targets gives it. Needed when the workspace has several targets.'),
  profile: given
    .optional()
    .describe('The profile of the target, exactly as list_targets gives it. Needed when the target has several profiles.'),
};

export const listTargetsInput = z.strictObject({
  workspace: workspace.optional().describe('Only this workspace. Without it, every workspace of the server.'),
});

export const checkConnectionInput = z.strictObject(target);

export const planSyncInput = z.strictObject({
  ...target,
  direction: z.literal('upload').describe('The only direction that is planned.'),
  paths: z
    .array(text(MAX_PATH))
    .min(1)
    .max(MAX_SELECTED)
    .optional()
    .describe('Files or folders to plan, relative to the local folder of the target, with "/" separators. Without it, the whole folder.'),
});

// The schema that the MCP library publishes, without its check: the library
// answers a refusal by a text of its own, which can quote the names that the
// client gave. The arguments are checked by `parsed`, in mcpTools.ts.
export function published<T extends z.ZodType>(schema: T): T {
  const standard = schema['~standard'];
  const unchecked = { ...standard, jsonSchema: standard.jsonSchema, validate: (value: unknown) => ({ value }) };
  return { '~standard': unchecked } as unknown as T;
}

// The results are open objects: a later version can add fields.
const failure = z.looseObject({ code: z.string(), message: z.string() });
const destination = z.looseObject({
  id: z.string(),
  protocol: z.string(),
  chain: z.array(z.looseObject({ host: z.string().nullable(), port: z.number(), username: z.string().nullable() })),
  remotePath: z.string(),
});
const count = z.looseObject({ total: z.number(), returned: z.number() });
const result = {
  schemaVersion: z.literal(SCHEMA_VERSION),
  ok: z.boolean(),
  error: failure.optional().describe('Why the call failed: a stable code, and a message.'),
};

export const listTargetsOutput = z.looseObject({
  ...result,
  workspaces: z
    .array(
      z.looseObject({
        workspace: z.string().describe('The identifier to give to the other tools of this server.'),
        folder: z.string(),
        ok: z.boolean().describe('Whether every target of the workspace is valid.'),
        targets: z
          .array(
            z.looseObject({
              entry: z.number(),
              name: z.string().nullable(),
              context: z.string(),
              localPath: z.string(),
              profile: z.string().nullable(),
              isDefaultProfile: z.boolean(),
              status: z.enum(['ok', 'error']),
              destination: destination.optional(),
              error: failure.optional(),
              warnings: z.array(failure),
            })
          )
          .optional(),
        problems: z.array(z.looseObject({ entry: z.number(), code: z.string(), message: z.string() })).optional(),
        counts: z.looseObject({ targets: count, problems: count }).optional(),
        truncated: z.boolean().optional(),
        error: failure.optional(),
      })
    )
    .optional(),
});

const connected = {
  ...result,
  workspace: z.string().optional(),
  target: z
    .looseObject({ entry: z.number(), name: z.string().nullable(), profile: z.string().nullable(), context: z.string() })
    .nullable()
    .optional(),
  destination: destination.nullable().optional(),
  policy: z.looseObject({ allowed: z.boolean().nullable() }).optional(),
  checks: z
    .array(
      z.looseObject({
        check: z.string(),
        status: z.enum(['ok', 'warning', 'failed', 'skipped']),
        code: z.string().optional(),
        message: z.string().optional(),
      })
    )
    .optional(),
};

export const checkConnectionOutput = z.looseObject(connected);

export const planSyncOutput = z.looseObject({
  ...connected,
  plan: z
    .looseObject({
      planVersion: z.number(),
      planId: z.string().describe('The SHA-256 of the whole plan, also when its lists are truncated.'),
      direction: z.literal('upload'),
      destination: z.string(),
      localRoot: z.string(),
      remoteRoot: z.string(),
      selection: z.number().describe('How many paths select the plan; 0 for the whole folder.'),
      createRemoteRoot: z.boolean(),
      operations: z.array(z.looseObject({ action: z.enum(['mkdir', 'upload']), path: z.string() })),
      extraneous: z.array(z.looseObject({ path: z.string(), type: z.string() })),
      skipped: z.array(z.looseObject({ path: z.string(), reason: z.string() })),
    })
    .optional(),
  counts: z.record(z.string(), count).optional(),
  truncated: z.boolean().optional().describe('Whether a list is incomplete: `counts` gives the total of each one.'),
});
