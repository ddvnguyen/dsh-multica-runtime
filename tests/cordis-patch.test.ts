import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import yaml from 'js-yaml'
import z from '@deepseek-ai/schemastery'
import BasicCompaction from '@deepseek-ai/dsh-compaction-basic'
import { Config as SessionPersistenceConfig } from '@deepseek-ai/dsh-session-persistence-jsonl'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { Config as ToolRegistryPtcConfig } from '@deepseek-ai/dsh-tool-registry-ptc'
import { Config as ToolSkillConfig } from '@deepseek-ai/dsh-tool-skill'

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PATCH_PATH = resolve(ROOT_DIR, 'cordis.patch.yml')
const PACKAGE_JSON_PATH = resolve(ROOT_DIR, 'package.json')

class JsExpression {
  constructor(readonly source: string) {}
}

const JS_EXPR_TYPE = new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  construct: (data: unknown): JsExpression => new JsExpression(String(data ?? '')),
})

const CORDIS_YAML_SCHEMA = yaml.DEFAULT_SCHEMA.extend([JS_EXPR_TYPE])

interface PatchEntry {
  readonly id?: string
  readonly disabled?: boolean | JsExpression
  readonly config?: Record<string, unknown>
  readonly insert?: readonly PatchEntry[]
}

/**
 * Evaluate `!!js` expressions in a parsed YAML value with explicit environment
 * bindings matching Cordis Loader's runtime context (`process.env`, `dshHomePath`).
 */
function evaluatePatchValue(value: unknown, env: Record<string, string | undefined>): unknown {
  if (value instanceof JsExpression) {
    const dshHomePath = (category: string): string => `/tmp/dsh-home/${category}`
    // eslint-disable-next-line @typescript-eslint/no-implied-eval -- test-only evaluation of repository-owned cordis.patch.yml !!js expressions
    const fn = new Function('process', 'dshHomePath', `return (${value.source})`) as (
      proc: { env: Record<string, string | undefined> },
      homePath: (category: string) => string,
    ) => unknown
    return fn({ env }, dshHomePath)
  }
  if (Array.isArray(value)) {
    return value.map(item => evaluatePatchValue(item, env))
  }
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      result[k] = evaluatePatchValue(v, env)
    }
    return result
  }
  return value
}

interface ObjectSchemaLike {
  (data?: never): unknown
  readonly dict?: Record<string, z<never, unknown>>
}

/**
 * Merge fork M-904 schema fields onto an installed upstream Schemastery object
 * schema only when the published npm package does not yet declare them.
 * Once the updated DSH package publishes with these fields, the installed
 * schema is used directly with zero overlay.
 */
function withTrackedM904Fields(
  base: ObjectSchemaLike,
  additions: Record<string, z<never, unknown>>,
): ObjectSchemaLike {
  const baseDict = base.dict ?? {}
  const missing: Record<string, z<never, unknown>> = {}
  for (const [key, fieldSchema] of Object.entries(additions)) {
    if (!(key in baseDict)) {
      missing[key] = fieldSchema
    }
  }
  if (Object.keys(missing).length === 0) return base
  return z.object({ ...baseDict, ...missing })
}

const PLUGIN_SCHEMAS: Readonly<Record<string, ObjectSchemaLike>> = {
  'session-persistence-jsonl': SessionPersistenceConfig,
  'system-prompt': SystemPrompt.Config,
  'compaction-basic': BasicCompaction.Config,
  'tool-skill': withTrackedM904Fields(ToolSkillConfig, {
    catalogMode: z.union([z.const('full'), z.const('compact')]).default('full'),
    catalogCompactMaxLength: z.number().default(120),
  }),
  'tool-registry-ptc': withTrackedM904Fields(ToolRegistryPtcConfig, {
    presentation: z.union(['ptc', 'codemode'] as const).default('ptc'),
    coreTools: z.array(z.string().min(1)).min(1).default(['read']),
    nativeTools: z.array(z.string().min(1)).default([]),
  }),
}

/**
 * Validate a plugin config object strictly against its Schemastery `Config`
 * schema: reject any key not declared in the schema's `dict`, then invoke the
 * schema to enforce value types, bounds, and union members.
 */
function validatePluginConfigStrict(
  pluginId: string,
  config: unknown,
  schemas: Readonly<Record<string, ObjectSchemaLike>> = PLUGIN_SCHEMAS,
): unknown {
  const schema = schemas[pluginId]
  if (schema === undefined) {
    throw new Error(`cordis.patch.yml configures plugin "${pluginId}" which has no registered Config schema in tests/cordis-patch.test.ts`)
  }
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(`plugin "${pluginId}" config must be a plain object`)
  }
  const dict = schema.dict
  if (dict === undefined) {
    throw new Error(`plugin "${pluginId}" Config schema does not expose an object dict`)
  }
  const allowedKeys = new Set(Object.keys(dict))
  const unknownKeys = Object.keys(config as Record<string, unknown>).filter(key => !allowedKeys.has(key))
  if (unknownKeys.length > 0) {
    throw new Error(
      `plugin "${pluginId}" config has unknown key(s): ${unknownKeys.join(', ')} (allowed: ${[...allowedKeys].join(', ')})`,
    )
  }
  return (schema as (data: unknown) => unknown)(config)
}

function loadRawPatch(): readonly PatchEntry[] {
  const raw = readFileSync(PATCH_PATH, 'utf8')
  const parsed = yaml.load(raw, { schema: CORDIS_YAML_SCHEMA })
  if (!Array.isArray(parsed)) {
    throw new Error('cordis.patch.yml must parse to a YAML sequence')
  }
  return parsed as PatchEntry[]
}

describe('cordis.patch.yml schema validation', () => {
  it.each([
    { label: 'default environment (unset env vars)', env: {} },
    { label: 'explicit DSH_TOOLS_MODE=codemode', env: { DSH_TOOLS_MODE: 'codemode' } },
    { label: 'explicit DSH_TOOLS_MODE=ptc', env: { DSH_TOOLS_MODE: 'ptc' } },
    {
      label: 'explicit MULTICA_DSH_SESSION_ROOT and DSH_TOOLS_MODE=ptc',
      env: { MULTICA_DSH_SESSION_ROOT: '/var/lib/multica/sessions', DSH_TOOLS_MODE: 'ptc' },
    },
  ])('validates every plugin config block strictly under $label', ({ env }) => {
    const entries = loadRawPatch()
    const validatedIds: string[] = []

    for (const entry of entries) {
      if (entry.id !== undefined && entry.config !== undefined) {
        const evaluated = evaluatePatchValue(entry.config, env)
        validatePluginConfigStrict(entry.id, evaluated)
        validatedIds.push(entry.id)
      }
    }

    expect(validatedIds).toEqual([
      'session-persistence-jsonl',
      'system-prompt',
      'compaction-basic',
      'tool-skill',
      'tool-registry-ptc',
    ])
  })

  it('evaluates DSH_TOOLS_MODE and MULTICA_DSH_SESSION_ROOT !!js expressions to expected values', () => {
    const entries = loadRawPatch()
    const byId = new Map(entries.filter(e => e.id !== undefined).map(e => [e.id!, e]))

    const defaultPtc = evaluatePatchValue(byId.get('tool-registry-ptc')?.config, {}) as Record<string, unknown>
    expect(defaultPtc.presentation).toBe('codemode')
    expect(defaultPtc.nativeTools).toEqual(['ask_user_question', 'exit_plan_mode', 'todo_write', 'skill'])

    const overridePtc = evaluatePatchValue(byId.get('tool-registry-ptc')?.config, { DSH_TOOLS_MODE: 'ptc' }) as Record<string, unknown>
    expect(overridePtc.presentation).toBe('ptc')

    const defaultSession = evaluatePatchValue(byId.get('session-persistence-jsonl')?.config, {}) as Record<string, unknown>
    expect(defaultSession.root).toBe('/tmp/dsh-home/sessions')

    const overrideSession = evaluatePatchValue(byId.get('session-persistence-jsonl')?.config, {
      MULTICA_DSH_SESSION_ROOT: '/custom/sessions',
    }) as Record<string, unknown>
    expect(overrideSession.root).toBe('/custom/sessions')
  })

  it('rejects unknown config keys with strict validation', () => {
    expect(() => validatePluginConfigStrict('tool-registry-ptc', {
      presentation: 'codemode',
      presentaton: 'typo',
    })).toThrow(/unknown key\(s\): presentaton/)

    expect(() => validatePluginConfigStrict('tool-skill', {
      catalogMode: 'compact',
      unknownOption: true,
    })).toThrow(/unknown key\(s\): unknownOption/)

    expect(() => validatePluginConfigStrict('compaction-basic', {
      headroomTokens: 16384,
      bogusKey: 1,
    })).toThrow(/unknown key\(s\): bogusKey/)
  })

  it('rejects invalid DSH_TOOLS_MODE and catalogMode values', () => {
    const entries = loadRawPatch()
    const ptcEntry = entries.find(entry => entry.id === 'tool-registry-ptc')
    const invalidPtc = evaluatePatchValue(ptcEntry?.config, { DSH_TOOLS_MODE: 'invalid-mode' })
    expect(() => validatePluginConfigStrict('tool-registry-ptc', invalidPtc)).toThrow()

    expect(() => validatePluginConfigStrict('tool-skill', { catalogMode: 'invalid-mode' })).toThrow()
    expect(() => validatePluginConfigStrict('tool-registry-ptc', { nativeTools: [''] })).toThrow()
  })

  it('allows DSH 0.4.0-rc.1 in package.json engines.dsh', () => {
    const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, 'utf8')) as {
      engines?: { dsh?: string }
    }
    expect(pkg.engines?.dsh).toContain('0.4.0-rc.1')
  })
})
