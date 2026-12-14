// Runtime-only lock: no profile writes and no model selection requests.
export function readPolicy(config) {
  const read = (key) => {
    const value = config[key];
    return value && typeof value.get === 'function' ? value.get() : value;
  };
  const enabled = read('enabled');
  if (typeof enabled !== 'boolean') throw new TypeError('default-model-lock: enabled must be boolean');
  if (!enabled) return { enabled: false };
  const provider = read('provider');
  const model = read('model');
  const effort = read('reasoningEffort');
  for (const [key, value] of [['provider', provider], ['model', model]]) {
    if (typeof value !== 'string' || !value.trim() || value !== value.trim()) {
      throw new TypeError(`default-model-lock: ${key} must be a non-empty, trimmed string`);
    }
  }
  if (typeof effort !== 'string' || effort !== effort.trim()) {
    throw new TypeError('default-model-lock: reasoningEffort must be a trimmed string (empty means omitted)');
  }
  return { enabled: true, selection: { provider, model, ...(effort === '' ? {} : { reasoningEffort: effort }) } };
}

/** Unwrap one reactive config field (or pass a plain value through). */
function readField(value) {
  return value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value;
}

const MNEMON_ENTRY_ID = 'mnemon';

/** Resolve the locked mnemon route, or undefined when the switch is off/incomplete. */
export function mnemonPlan(config) {
  const group = readField(config?.mnemonTaskAgent);
  if (group === null || typeof group !== 'object' || readField(group.enabled) !== true) return undefined;
  const provider = readField(group.provider);
  const model = readField(group.model);
  if (typeof provider !== 'string' || !provider.trim() || typeof model !== 'string' || !model.trim()) return undefined;
  return { mode: 'fixed', provider: provider.trim(), model: model.trim() };
}

/**
 * Intercept configuration reads of the mnemon entry and force the locked route.
 *
 * This is the in-memory half of the lock: whatever the profile file or mnemon's
 * own settings page says, the value mnemon actually receives is the locked one.
 * A listener on the root context sees every plugin's config waterfall, and the
 * dispatch binds `this` to the fiber being configured, so one comparison decides
 * whether this read belongs to mnemon.
 */
export function installMnemonGuard(ctx, config) {
  const root = resolveRoot(ctx);
  if (root === null || typeof root !== 'object' || typeof root.on !== 'function') return;
  let warned = false;
  ctx.effect(() => {
    const dispose = root.on('internal/config', function (raw, next) {
      const value = next();
      // `this` is the fiber being configured; only the mnemon entry is ours to rewrite.
      if (this?.entry?.options?.id !== MNEMON_ENTRY_ID) return value;
      const plan = mnemonPlan(config);
      if (plan === undefined) return value;
      if (value === null || typeof value !== 'object') return value;
      const current = value.taskAgentModel;
      if (current && current.mode === plan.mode && current.provider === plan.provider && current.model === plan.model) return value;
      if (!warned) {
        warned = true;
        console.warn(`[default-model-lock] mnemon 配置里的任务代理模型与锁定值不同（${current?.provider ?? '空'}/${current?.model ?? '空'}），已按锁定值 ${plan.provider}/${plan.model} 运行。`);
      }
      return { ...value, taskAgentModel: { ...(current !== null && typeof current === 'object' ? current : {}), ...plan } };
    });
    return () => {
      if (typeof dispose === 'function') dispose();
    };
  }, 'default-model-lock: mnemon config guard');
}

/**
 * Resolve the root context.
 *
 * dsh 0.3.0 (Cordis 4.0.0-rc.12) removed `ctx.root`: reading it without an
 * `inject` declaration throws `cannot get property "root" without inject`.
 * The root context is the `Context.root` symbol, readable from plain JS as
 * `Symbol.for('cordis.root')`. Older 0.2.x runtimes keep `ctx.root`.
 */
function resolveRoot(ctx) {
  // 0.3.x: the symbol is the only way to reach the root context.
  try {
    const root = ctx[Symbol.for('cordis.root')];
    if (root) return root;
  } catch {
    // Older/newer runtime without the symbol.
  }
  // 0.2.x compatibility: the property accessor still resolves fine there.
  try {
    const root = ctx.root;
    if (root) return root;
  } catch {
    // 0.3.x throws when the symbol lookup failed too.
  }
  return ctx;
}

/**
 * Mirror the mnemon task-agent route into mnemon's own plugin config.
 *
 * mnemon's `taskAgentModel` is not a volatile settings field, so the settings
 * form cannot write it; `configEditor` can. The write only happens when the
 * stored value differs, so the profile reconcile each write triggers cannot
 * loop back into another write.
 */
export function installMnemonTaskAgent(ctx, config) {
  ctx.inject(['configEditor'], (child) => {
    let writing = false;
    const applyPlan = async (plan) => {
      if (writing) return;
      const editor = child.get('configEditor');
      if (!editor || typeof editor.edit !== 'function' || typeof editor.entries !== 'function') return;
      const entry = editor.entries().find((candidate) => candidate?.options?.id === MNEMON_ENTRY_ID);
      if (!entry) return;
      const current = entry.options?.config?.taskAgentModel;
      if (current && current.mode === plan.mode && current.provider === plan.provider && current.model === plan.model) return;
      writing = true;
      try {
        // Keep any sibling key mnemon's own schema already carries (e.g. followConversation).
        await editor.edit(entry, (raw) => {
          const config = raw !== null && typeof raw === 'object' ? raw : {};
          const base = config.taskAgentModel !== null && typeof config.taskAgentModel === 'object' ? config.taskAgentModel : {};
          return { ...config, taskAgentModel: { ...base, ...plan } };
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[default-model-lock] 写入 mnemon taskAgentModel 失败：${message}`);
      } finally {
        writing = false;
      }
    };
    child.effect(() => {
      // Reading the reactive fields is what subscribes this effect to form edits.
      const plan = mnemonPlan(config);
      if (plan === undefined) return;
      // Yield the current reconcile before writing config from inside a plugin.
      const timer = setTimeout(() => void applyPlan(plan), 800);
      return () => clearTimeout(timer);
    });
  });
}

const installations = new WeakMap();

export function installLock(ctx, config, originalSymbol) {
  const service = ctx.get('agentDefaultModel');
  if (!service) throw new Error('default-model-lock: agentDefaultModel is unavailable');
  const target = service[originalSymbol] ?? service;
  if (installations.has(target)) throw new Error('default-model-lock: another lock owns this service');
  const keys = ['currentSelection', 'saveSelection'];
  const descriptors = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(target, key)]));
  const original = Object.fromEntries(keys.map((key) => [key, target[key]]));
  for (const key of keys) {
    if (typeof original[key] !== 'function') throw new TypeError(`default-model-lock: missing ${key}`);
    const descriptor = descriptors.get(key);
    if (descriptor && !descriptor.configurable) throw new TypeError(`default-model-lock: ${key} is not configurable`);
  }
  if (!Object.isExtensible(target)) throw new TypeError('default-model-lock: service is not extensible');
  let active = true;
  const wrappers = {
    currentSelection: function (...args) {
      if (!active) return Reflect.apply(original.currentSelection, this, args);
      const policy = readPolicy(config);
      return policy.enabled ? { ...policy.selection } : Reflect.apply(original.currentSelection, this, args);
    },
    saveSelection: async function (...args) {
      if (!active) return Reflect.apply(original.saveSelection, this, args);
      const policy = readPolicy(config);
      if (!policy.enabled) return Reflect.apply(original.saveSelection, this, args);
      // Intentionally never enter the original serialized save queue while locked.
    },
  };
  const token = {};
  installations.set(target, token);
  const dispose = () => {
    if (!active) return;
    active = false;
    for (const key of keys) {
      // Do not clobber a later third-party patch.
      if (Object.getOwnPropertyDescriptor(target, key)?.value !== wrappers[key]) continue;
      const descriptor = descriptors.get(key);
      if (descriptor) Object.defineProperty(target, key, descriptor);
      else delete target[key];
    }
    if (installations.get(target) === token) installations.delete(target);
  };
  try {
    for (const key of keys) Object.defineProperty(target, key, {
      configurable: true, writable: true, enumerable: descriptors.get(key)?.enumerable ?? false,
      value: wrappers[key],
    });
    ctx.effect(() => dispose);
  } catch (error) {
    dispose();
    throw error;
  }
  return dispose;
}
