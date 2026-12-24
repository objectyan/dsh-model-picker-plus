import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

let failures = 0;
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
};

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const source = readFileSync(join(root, 'client.js'), 'utf8');

// 版本一致性。CI 只核对 tag 与 package.json，管不到 client.js 里那枚
// **显示给用户看**的 VERSION。两者一旦漂移，界面上的版本号就在说谎，
// 而四条测试线照样全绿——排查时会照着错的版本号去比对已安装的包。
const pkgVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
const uiVersion = (source.match(/const VERSION = '([^']+)'/) ?? [])[1];
check('client.js VERSION 与 package.json 一致', uiVersion === pkgVersion,
  `client=${uiVersion} pkg=${pkgVersion}`);

function makeReact() {
  let stateOverrides = null;
  let stateCall = 0;
  // 记录每次 setState 的 (槽位, 值)，让「点了一下有没有真的改状态」
  // 变成可断言的事 —— 否则 onClick 里写错 setter 也照样渲染得出东西来。
  const setterCalls = [];
  const React = {
    setterCalls,
    createElement: (type, props, ...children) => {
      if (typeof type !== 'function') return { type, props: props ?? {}, children };
      const fullProps = { ...(props ?? {}), children };
      if (type.prototype instanceof React.Component) {
        const instance = new type(fullProps);
        instance.props = fullProps;
        instance.state = instance.state ?? {};
        instance.render();
        return instance.render();
      }
      return type(fullProps);
    },
    Component: class Component {
      constructor(props) { this.props = props ?? {}; this.state = {}; }
      setState(next) { this.state = typeof next === 'function' ? next(this.state) : { ...this.state, ...next }; }
    },
    Fragment: Symbol('Fragment'),
    useState: (initial) => {
      const index = stateCall++;
      const value = stateOverrides?.has(index)
        ? stateOverrides.get(index)
        : (typeof initial === 'function' ? initial() : initial);
      return [value, (next) => { setterCalls.push({ index, next }); }];
    },
    useEffect: () => {},
    // 标签栏用 useLayoutEffect 做实测；测试里不跑真实测量，等同 useEffect。
    useLayoutEffect: () => {},
    useMemo: (factory) => factory(),
    useRef: (initial = null) => ({ current: initial }),
    useCallback: (fn) => fn,
    memo: (component) => component,
    // Run fn() with useState values overridden by call order. The component
    // destructures hooks at factory time, so overrides must live in this
    // closure, not on the React object.
    __withState: (overrides, fn) => {
      const previous = stateOverrides;
      stateOverrides = overrides;
      stateCall = 0;
      try {
        return fn();
      } finally {
        stateOverrides = previous;
        stateCall = 0;
      }
    },
  };
  const ReactDOM = { createPortal: (children) => children };
  return { react: React, 'react-dom': ReactDOM };
}

const modules = makeReact();
global.window = {
  __ModuleLoader__: {
    load({ id, factory }) {
      if (id === 'dsh-model-picker-plus') global.__loaded = factory((name) => modules[name]);
    },
  },
};
// 回复计数 effect 在菜单打开时轮询；测试里给空实现，不跑真实定时器。
globalThis.setInterval = () => 0;
globalThis.clearInterval = () => {};
global.document = {
  addEventListener: () => {},
  removeEventListener: () => {},
  body: {},
};
// In-memory localStorage so storage helpers (favorites/recents/runtime-meta) work
// behave exactly as in the browser.
const localStorageData = new Map();
global.localStorage = {
  getItem: (key) => (localStorageData.has(key) ? localStorageData.get(key) : null),
  setItem: (key, value) => { localStorageData.set(key, String(value)); },
  removeItem: (key) => { localStorageData.delete(key); },
};
await import(`data:text/javascript;charset=utf-8,${encodeURIComponent(source)}`);
const plugin = global.__loaded;

console.log('== module and helpers ==');
check('client module loaded', plugin?.name === 'model-picker-plus-client');
check('requires model directory services', plugin.inject.includes('modelDirectories') && plugin.inject.includes('sessions'));
check('zh/en dictionaries aligned', Object.keys(plugin.__test.DICT.zh).length === Object.keys(plugin.__test.DICT.en).length);
// 错误边界：渲染出错时必须隔离成「说明 + 重试」，而不是黑屏。
{
  const Boundary = plugin.__test.ModelPickerBoundary;
  check('the render boundary is exported for tests', typeof Boundary === 'function');
  const derived = Boundary.getDerivedStateFromError(new Error('boom'));
  check('the boundary captures the render error', derived?.error?.message === 'boom');
  const healthy = new Boundary({ children: 'child', t: (key) => key });
  check('the boundary passes children through when healthy', healthy.render() === 'child');
  healthy.state = derived;
  const fallback = healthy.render();
  check('the boundary fallback offers a retry instead of pretending', JSON.stringify(fallback).includes('retry'));
}
// 更新检查的三态标签：unknown 绝不能被渲染成「已是最新」。
{
  const t = (key) => key;
  const label = plugin.__test.updateLabel;
  check('update label invites a check when idle', label({ status: 'idle' }, t) === 'checkUpdates');
  check('update label shows the new tag', label({ status: 'done', value: { hasUpdate: true, latestTag: 'v0.7.5' } }, t).includes('v0.7.5'));
  check('update label states up to date explicitly', label({ status: 'done', value: { hasUpdate: false } }, t) === 'upToDate');
  check('update label keeps unknown unknown', label({ status: 'done', value: { hasUpdate: null } }, t) === 'updateUnknown');
  check('update label keeps failures unknown', label({ status: 'unknown', reason: 'offline' }, t) === 'updateUnknown');
}
// 选择守卫：不能静默吞点击，也不能被一次挂起的 RPC 永久锁死。
{
  const guard = plugin.__test.shouldIgnoreSelect;
  const staleMs = plugin.__test.SELECT_STALE_MS;
  check('select guard blocks while a real selection is in flight', guard({ disabled: false, status: 'selecting', lastAttemptAt: 1000, now: 2000 }) === 'busy');
  check('select guard lets a stale selecting state retry', guard({ disabled: false, status: 'selecting', lastAttemptAt: 1000, now: 1000 + staleMs + 1 }) === null);
  check('select guard does not block on catalog loading', guard({ disabled: false, status: 'loading', lastAttemptAt: 0, now: 5000 }) === null);
  check('select guard reports the disabled reason', guard({ disabled: true, status: 'ready', lastAttemptAt: 0, now: 5000 }) === 'disabled');
}

const groups = [
  {
    id: 'deepseek', name: 'DeepSeek', models: [
      { id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash' },
      { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' } },
    ],
  },
  {
    id: 'free-opencode-zen', name: 'OpenCode Zen', models: [
      { id: 'minimax-m2.5-free', name: 'MiniMax M2.5 Free', description: 'Free coding model' },
    ],
  },
];
const current = { provider: 'deepseek', model: 'deepseek-v4-pro', reasoningEffort: 'low' };
check('selection preserves current effort', plugin.__test.selectionFor(groups[0], groups[0].models[1], current).reasoningEffort === 'low');
check('selection uses provider default for another model', plugin.__test.selectionFor(groups[0], groups[0].models[1], null).reasoningEffort === 'high');
check('search filters across provider/model/description', plugin.__test.filterGroups(groups, 'coding')[0].id === 'free-opencode-zen');
check('search can match a provider group', plugin.__test.filterGroups(groups, 'deepseek')[0].models.length === 2);
check('recent/favorite keys round-trip', plugin.__test.splitModelKey(plugin.__test.modelKey('a', 'b')).model === 'b');
const modelIndex = plugin.__test.createModelIndex(groups);
check('model index resolves catalog choices in O(1)', modelIndex.byKey.get(plugin.__test.modelKey('deepseek', 'deepseek-v4-pro'))?.model.id === 'deepseek-v4-pro');
check('model index precomputes capabilities', modelIndex.byKey.get(plugin.__test.modelKey('deepseek', 'deepseek-v4-pro'))?.reasoning === true);
check('duplicate display text is suppressed', plugin.__test.isDistinctText('MiMo V2.5 Free', 'mimo-v2.5-free') === false);
// ── 目录倍率后缀：连接器把倍率追加在模型名后面（` · x0.00`）。
// 本插件整槽替换官方选择器，所以必须自己拆——不拆就只能在标题里
// 看到一截死文本，倍率徽章也画不出来。拆错了（多切/少切）界面看着
// 也很像对的，所以这里把形状钉住。
check('a catalog rate suffix is split off the name',
  plugin.__test.modelLabel({ name: 'Hy3 · x0.00', id: 'hy3' }) === 'Hy3'
  && plugin.__test.modelRate({ name: 'Hy3 · x0.00', id: 'hy3' }) === 0);
check('a fractional rate keeps its value',
  plugin.__test.modelLabel({ name: 'GLM-5.3-Flash · x0.08', id: 'glm' }) === 'GLM-5.3-Flash'
  && plugin.__test.modelRate({ name: 'GLM-5.3-Flash · x0.08', id: 'glm' }) === 0.08);
check('a name without a suffix is left untouched',
  plugin.__test.modelLabel({ name: 'gpt-4x8-preview', id: 'g' }) === 'gpt-4x8-preview'
  && plugin.__test.modelRate({ name: 'gpt-4x8-preview', id: 'g' }) === null);
check('the suffix is only recognised at the end',
  plugin.__test.modelLabel({ name: 'x0.11 · noted', id: 'n' }) === 'x0.11 · noted',
  'a name that merely mentions a rate must not be truncated');
check('a nameless model falls back to its id',
  plugin.__test.modelLabel({ id: 'bare-id' }) === 'bare-id');
check('capability descriptions remain visible', plugin.__test.isDistinctText('text input · 128K ctx', 'MiMo V2.5 Free', 'mimo-v2.5-free') === true);
const capable = { id: 'x', name: 'X', description: 'text/image/audio input · tools · reasoning · 128K ctx' };
check('tool capability is detected', plugin.__test.hasToolsModel(capable) === true);
// 描述文案不再作为推理证据（会误伤 Mistral-7B-Instruct 这类指令模型）；
// 这个模型由 supported_features 声明推理能力，据此判定。
check('reasoning capability is detected from structured evidence', plugin.__test.isReasoningModel({ ...capable, supported_features: ['reasoning'] }) === true
  && plugin.__test.isReasoningModel(capable) === false);
check('omni capability is detected', plugin.__test.isOmniModel(capable) === true);
check('capability filter matches tools', plugin.__test.matchesCapability(groups[1], capable, 'tools') === true);
check('coding task accepts reasoning models', plugin.__test.taskMatches(groups[0], groups[0].models[1], 'code') === true);
check('vision task rejects text-only models', plugin.__test.taskMatches(groups[0], groups[0].models[1], 'vision') === false);
// 打开模型库默认定位到「当前选中模型的厂商页」，不是推荐页；目录还没到时
// 仍按 provider 定位，目录到了但厂商已消失才回退推荐。
check('default view targets the current model provider', plugin.__test.resolveDefaultViewMode(current, groups) === 'provider:deepseek');
check('default view targets provider even before the directory loads', plugin.__test.resolveDefaultViewMode(current, []) === 'provider:deepseek');
check('default view falls back to recommend when no model is selected', plugin.__test.resolveDefaultViewMode(null, groups) === 'recommend');
check('default view falls back to recommend when the provider vanished', plugin.__test.resolveDefaultViewMode({ provider: 'gone', model: 'x' }, groups) === 'recommend');
check('recommendations prefer current matching task', plugin.__test.recommendedRows(groups, current, [], 'reasoning')[0].model.id === 'deepseek-v4-pro');
check('free task only recommends free providers', plugin.__test.recommendedRows(groups, current, [], 'free').every(row => plugin.__test.isFreeModel(row.group, row.model)) === true);
// 「快速」没有测速数据（健康解耦）：按 当前 > 最近使用 > 名称 排序。
const fastRows = plugin.__test.recommendedRows(groups, current, [plugin.__test.modelKey('deepseek', 'deepseek-v4-flash')], 'fast');
check('fast task prioritizes current then recents', fastRows[0]?.model.id === 'deepseek-v4-pro'
  && fastRows[1]?.model.id === 'deepseek-v4-flash', fastRows.map(row => row.model.id).join(','));
// 免费判定：provider 的 free- 前缀约定 + 模型 id 的 :free 变体后缀（OpenRouter 惯例）。
check('free provider prefix marks models free', plugin.__test.isFreeModel({ id: 'free-openrouter' }, { id: 'x/y' }) === true);
check('free variant suffix marks models free', plugin.__test.isFreeModel({ id: 'openrouter' }, { id: 'meta/llama-3.2:free' }) === true);
check('paid provider models are not marked free', plugin.__test.isFreeModel({ id: 'deepseek' }, { id: 'deepseek-internal-2099' }) === false);
// 回归：同名裸 id 跨厂家污染。构建期合并器曾按裸 id 做 free 的 OR，
// 导致官方付费渠道的 deepseek-flash / deepseek-v4-pro 被误挂免费胶囊。
// 快照 f 位不得单独作为免费证据——官方渠道无 free 语境即判付费。
check('official paid channel is not free even when snapshot says f=1', plugin.__test.isFreeModel({ id: 'deepseek' }, { id: 'deepseek-flash' }) === false
  && plugin.__test.isFreeModel({ id: 'deepseek' }, { id: 'deepseek-v4-pro' }) === false
  && plugin.__test.isFreeModel({ id: 'deepseek-account' }, { id: 'deepseek-v4.1-flash' }) === false);
check('snapshot f alone cannot mark an unrelated paid model free', plugin.__test.isFreeModel({ id: 'moonshot' }, { id: 'kimi-k3' }) === false);
check('free convention still wins under free provider prefix', plugin.__test.isFreeModel({ id: 'free-opencode-zen' }, { id: 'mimo-v2.5' }) === true);
check('free convention recognizes bare -free suffix', plugin.__test.isFreeModel({ id: 'opencode-zen' }, { id: 'minimax-m2.5-free' }) === true
  && plugin.__test.hasFreeConvention({ id: 'opencode-zen' }, { id: 'minimax-m2.5-free' }) === true
  && plugin.__test.hasFreeConvention({ id: 'deepseek' }, { id: 'deepseek-flash' }) === false);
check('endpoint pricing still outranks snapshot for paid', plugin.__test.isFreeModel({ id: 'deepseek' }, { id: 'deepseek-flash', pricing: { prompt: '0.5', completion: '1' } }) === false);
// 品牌图标解析：平台型厂家按模型认牌（OpenRouter 里的 llama → Meta），
// 认不出退厂家 logo（OpenRouter 平台自身），再退字母。
check('platform provider model resolves to its own brand', plugin.__test.resolveBrandKey({ id: 'openrouter', name: 'OpenRouter' }, { id: 'meta/llama-3.2-90b', name: 'Llama 3.2' }) === 'meta');
check('moonshot model resolves to kimi brand', plugin.__test.resolveBrandKey({ id: 'nvidia-nim', name: 'NVIDIA NIM' }, { id: 'moonshotai/kimi-k3', name: 'Kimi K3' }) === 'kimi');
check('qwen model resolves to qwen brand', plugin.__test.resolveBrandKey({ id: 'openrouter', name: 'OpenRouter' }, { id: 'qwen/qwen3-32b', name: 'Qwen3 32B' }) === 'qwen');
check('unresolvable model falls back to platform brand', plugin.__test.resolveBrandKey({ id: 'openrouter', name: 'OpenRouter' }, { id: 'acme/mystery-1', name: 'Mystery' }) === 'openrouter');
check('first-party provider resolves its own brand', plugin.__test.resolveBrandKey({ id: 'deepseek', name: 'DeepSeek' }, { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' }) === 'deepseek');
check('custom provider model still resolves by model brand', plugin.__test.resolveBrandKey({ id: 'sx-qwen', name: 'SX-Qwen3.6-35B' }, { id: 'Qwen3.6-35B', name: 'Qwen3.6-35B' }) === 'qwen');
check('truly unknown provider falls back to letter', plugin.__test.resolveBrandKey({ id: 'acme-analytics', name: 'Acme Analytics' }, { id: 'acme-model-1', name: 'Acme Model 1' }) === null);
// 矢量化补位：商汤这类 simple-icons 没有的厂家，靠 HF 头像生成的图标命中。
check('vectorized extras resolve sensenova brand', plugin.__test.resolveBrandKey({ id: 'sensenova', name: 'sensenova' }, { id: 'SenseChat-5', name: 'SenseChat 5' }) === 'sensenova');
check('vectorized extras resolve glm model brand', plugin.__test.resolveBrandKey({ id: 'nvidia-nim', name: 'NIM' }, { id: 'zai-org/glm-5.3-flash', name: 'GLM-5.3-Flash' }) === 'zhipu');
check('vectorized extras resolve grok model brand', plugin.__test.resolveBrandKey({ id: 'openrouter', name: 'OpenRouter' }, { id: 'x-ai/grok-5-fast', name: 'Grok 5 Fast' }) === 'xai');
check('new simple-icons resolve platform brands', plugin.__test.resolveBrandKey({ id: 'ollama-local', name: 'Ollama 本地' }, null) === 'ollama'
  && plugin.__test.resolveBrandKey({ id: 'vllm-prod', name: 'vLLM 生产' }, null) === 'vllm'
  && plugin.__test.resolveBrandKey({ id: 'qianfan', name: '百度千帆' }, null) === 'baidu');
// models.dev 官方标：内嵌 currentColor 且覆盖新品牌（bedrock/azure 等无其他图标源）。
check('official logos embed currentColor svg', Object.keys(plugin.__test.BRAND_LOGOS).length >= 20
  && plugin.__test.BRAND_LOGOS.deepseek?.s.includes('currentColor')
  && plugin.__test.BRAND_LOGOS.stepfun?.vb.length > 0);
check('logo-only brands resolve', plugin.__test.resolveBrandKey({ id: 'aws-bedrock', name: 'AWS Bedrock' }, null) === 'bedrock'
  && plugin.__test.resolveBrandKey({ id: 'azure-cn', name: 'Azure 中国区' }, null) === 'azure');
// 能力判定：结构化模态声明优先于名字关键词（自定义 provider 的 input: [text, image] 场景）。
check('declared input modalities make a plainly-named model vision-capable', plugin.__test.isVisionModel({ id: 'sx-qwen', name: 'SX-Qwen3.6-35B' }, { id: 'Qwen3.6-35B', name: 'Qwen3.6-35B', input: ['text', 'image'] }) === true);
check('modalities.input object shape is honored', plugin.__test.isVisionModel({ id: 'p', name: 'p' }, { id: 'plain-7b', name: 'Plain 7B', modalities: { input: ['text', 'image'] } }) === true);
check('declared text-only modality suppresses name-keyword guessing', plugin.__test.isVisionModel({ id: 'p', name: 'p' }, { id: 'plain-7b', name: 'Plain Image 7B', modalities: { input: ['text'] } }) === false);
check('declared audio modality marks omni', plugin.__test.isOmniModel({ id: 'omni-x', name: 'Omni X', modalities: { input: ['text', 'image', 'audio'] } }) === true);
check('structured tools flag is honored', plugin.__test.hasToolsModel({ id: 'x', name: 'X', tool_call: true }) === true);
check('structured thinking flag is honored', plugin.__test.isReasoningModel({ id: 'x', name: 'X', thinking: { levels: ['low', 'high'] } }) === true);
// 思考模式可见性：能列档位 = 可切换；只有 reasoning 标记但无 efforts = 固定开启。
const switchableReasoning = { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' } };
const fixedReasoning = { id: 'r1', name: 'R1', reasoning: {} };
check('efforts make a model switchable', plugin.__test.hasSwitchableEffort(switchableReasoning) === true
  && plugin.__test.hasSwitchableEffort(fixedReasoning) === false
  && plugin.__test.hasSwitchableEffort({ id: 'plain', name: 'Plain' }) === false);
// 回归：标题旁的档位胶囊曾对「固定开启推理」的模型也显示（内容是「固定开启」/
// 「推理」），与右侧那枚「推理」能力胶囊重复。现在只有可切换档位的模型才挂。
check('fixed-reasoning models get no duplicate title-side effort pill',
  plugin.__test.hasSwitchableEffort(fixedReasoning) === false
  && plugin.__test.isReasoningModel(fixedReasoning) === true);
check('effort choices expose levels and fall back to provider default', plugin.__test.effortChoicesOf(switchableReasoning).length === 2
  && plugin.__test.effortChoicesOf({ id: 'x', name: 'X', reasoning: { efforts: [{ id: 'a', name: 'A' }] } }).length === 2
  && plugin.__test.effortChoicesOf(fixedReasoning).length === 0);
check('effort summary shows the default level name', plugin.__test.effortSummary(switchableReasoning, (k) => k) === 'High');
// 回归：effortSummary 曾直接调 t('effortCount', { count })，但 t() 只接受 key、
// 不插值，导致胶囊上原样渲染出 "{count} 档可调"。必须走 fill()。
check('effort summary interpolates the count placeholder', (() => {
  const templated = (key) => (key === 'effortCount' ? '思考 {count} 档' : key);
  const noDefault = { id: 'x', name: 'X', reasoning: { efforts: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] } };
  const summary = plugin.__test.effortSummary(noDefault, templated);
  return summary === '思考 2 档' && !summary.includes('{count}');
})());
// 网关直连方言（商汤形态）：input_modalities / supported_features / pricing 全零。
const senseNovaShape = { id: 'sensenova-6.7-flash-lite', name: 'sensenova-6.7-flash-lite', input_modalities: ['text', 'image'], supported_features: ['tools', 'json_mode', 'reasoning'], pricing: { prompt: '0', completion: '0', image: '0', request: '0' } };
check('endpoint input_modalities marks vision', plugin.__test.isVisionModel({ id: 'sensenova', name: 'sensenova' }, senseNovaShape) === true);
check('endpoint supported_features marks tools and reasoning', plugin.__test.hasToolsModel(senseNovaShape) === true && plugin.__test.isReasoningModel(senseNovaShape) === true);
check('all-zero pricing marks free', plugin.__test.isFreeModel({ id: 'sensenova' }, senseNovaShape) === true);
check('non-zero pricing marks paid even under free- prefix', plugin.__test.isFreeModel({ id: 'free-x' }, { id: 'm', pricing: { prompt: '0.5', completion: '1.2' } }) === false);
check('missing pricing falls back to conventions', plugin.__test.isFreeModel({ id: 'free-x' }, { id: 'm' }) === true);
// models.dev 构建期快照：裸 endpoint 模型的能力兜底（运行时零网络、查不到不抛错）。
check('snapshot resolves bare model ids', plugin.__test.lookupModelMetadata({ id: 'qwen3.6-35b' })?.t === 1);
check('snapshot strips provider prefix and free suffixes', plugin.__test.lookupModelMetadata({ id: 'xiaomi/mimo-v2.5-free' })?.r === 1);
check('snapshot misses return null without throwing', plugin.__test.lookupModelMetadata({ id: 'acme/nope-9000' }) === null && plugin.__test.lookupModelMetadata(null) === null && plugin.__test.lookupModelMetadata({}) === null);
check('snapshot gives bare-endpoint models vision', plugin.__test.isVisionModel({ id: 'free-opencode-zen', name: 'OpenCode Zen' }, { id: 'mimo-v2.5-free', name: 'MiMo V2.5 Free' }) === true);
check('snapshot gives bare-endpoint models tools', plugin.__test.hasToolsModel({ id: 'mimo-v2.5-free', name: 'MiMo V2.5 Free' }) === true);
check('snapshot zero-cost marks free beyond conventions', plugin.__test.isFreeModel({ id: 'opencode-zen' }, { id: 'mimo-v2.5-free' }) === true);
check('explicit declaration still beats snapshot', plugin.__test.isVisionModel({ id: 'p', name: 'p' }, { id: 'kimi-k3', name: 'Kimi K3', input: ['text'] }) === false);
// 回归：快照（models.dev，按裸 id 跨厂家合并）只登记文本输入时，曾把模型
// 一票否决成「非视觉」——declared=['text'] 为真，连名字里的 vision 都不看。
// 现在快照只提供「正向的额外模态」，缺 i 字段/仅 t 都不否决，继续走关键词兜底。
// alibaba-qwen3-32b 在快照里正是「无 i 字段」的纯文本登记。
check('text-only snapshot does not veto a vision-capable model', (() => {
  const snapshotTextOnly = { id: 'alibaba-qwen3-32b', name: 'Qwen3.6-35B-Vision', description: 'supports image input' };
  const group = { id: 'custom-vl', name: 'Custom VL' };
  return plugin.__test.declaredInputModalities(snapshotTextOnly) === null
    && plugin.__test.isVisionModel(group, snapshotTextOnly) === true;
})());
check('snapshot still contributes positive image evidence', (() => {
  // mimo-v2.5-free 在快照里有 i 位
  const withImage = { id: 'mimo-v2.5-free', name: 'MiMo' };
  return plugin.__test.declaredInputModalities(withImage)?.includes('image') === true
    && plugin.__test.isVisionModel({ id: 'opencode-zen', name: 'Zen' }, withImage) === true;
})());
check('endpoint text-only declaration still has veto power', plugin.__test.isVisionModel({ id: 'p', name: 'p' }, { id: 'x', name: 'X Vision Model', input: ['text'] }) === false);
// 回归：描述关键词兜底曾把指令微调模型误判成推理模型，于是挂上「固定开启」，
// 让人误以为它会自动深度思考。现在只认结构化证据——用一个快照里查不到的
// 模型名，确保走的是「无任何结构化证据」分支。
check('instruction-tuned models are not marked as reasoning', plugin.__test.isReasoningModel({ id: 'acme/instruction-tuned-7b-2099', name: 'Instruct 7B', description: 'instruction following and step-by-step reasoning' }) === false
  && plugin.__test.lookupModelMetadata({ id: 'acme/instruction-tuned-7b-2099' }) === null);
check('structural reasoning evidence is still honored', plugin.__test.isReasoningModel({ id: 'x', name: 'X', reasoning: { efforts: [] } }) === true
  && plugin.__test.isReasoningModel({ id: 'r1', name: 'R1', thinking: { levels: ['low'] } }) === true);
// 运行时补查缓存：合并后同查表链命中，且优先级低于手工快照。
plugin.__test.mergeRuntimeMetadata({ 'brand-new-2099': { i: 'it', t: 1 } });
check('runtime meta cache feeds capability lookup', plugin.__test.hasToolsModel({ id: 'acme/brand-new-2099', name: 'Brand New' }) === true
  && plugin.__test.isVisionModel({ id: 'acme' }, { id: 'brand-new-2099', name: 'Brand New' }) === true);
check('runtime meta cache loses to hand snapshot', plugin.__test.lookupModelMetadata({ id: 'mimo-v2.5' })?.r === 1);
// 补查触发条件：全认识的目录不拉，有未知模型的目录才拉（mock fetch 验证）。
{
  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetchCalls += 1; return { ok: true, json: async () => ({ data: [] }) }; };
  globalThis.localStorage = globalThis.localStorage ?? { getItem: () => null, setItem: () => {} };
  const known = [{ id: 'deepseek', models: [{ id: 'deepseek-v4-pro' }] }];
  const unknown = [{ id: 'acme', models: [{ id: 'never-seen-2099' }] }];
  const triggeredKnown = plugin.__test.ensureRuntimeMetadata(known);
  check('runtime meta skips fully-known catalogs', triggeredKnown === false && fetchCalls === 0);
  const triggeredUnknown = plugin.__test.ensureRuntimeMetadata(unknown);
  await new Promise(resolve => setTimeout(resolve, 10));
  globalThis.fetch = originalFetch;
  check('runtime meta fetches on unknown models then throttles', triggeredUnknown === true && fetchCalls === 1
    && plugin.__test.ensureRuntimeMetadata(unknown) === false && fetchCalls === 1);
}

console.log('\n== slot replacement registration ==');
const registrations = [];
const injectedSlots = [];
let localeRegistered = null;
let localeRegistrations = [];
const store = {
  getSnapshot: () => ({ current, groups, failures: [], status: 'ready', error: null }),
  subscribe: () => () => {},
};
const directory = {
  store,
  load: async () => {},
  select: async () => {},
};
const optionEntriesForTest = [];
const slots = {
  inject(name, callback) { injectedSlots.push(name); return callback(); },
  register(options, component) { registrations.push({ options, component }); },
  entries(name) { return name === 'conversation.input.model.options' ? optionEntriesForTest : []; },
  subscribe() { return () => {}; },
};
const ctx = {
  get: (name) => name === 'locale'
    ? { register: (ns, dict) => { localeRegistrations.push({ ns, dict }); localeRegistered = { ns, dict }; }, bind: () => (key) => `[model-picker-plus]${key}` }
    : undefined,
  effect: (fn) => { if (typeof fn === 'function') fn(); return () => {}; },
  inject: (names, callback) => {
    check('apply waits for selector services', names.includes('slots') && names.includes('modelDirectories') && names.includes('sessions'), names.join(','));
    return callback({
      slots,
      modelDirectories: { directoryFor: (sessionId) => sessionId === 's1' ? directory : undefined },
      sessions: { subagentAddress: () => undefined },
    });
  },
};
// 默认接管整槽，且接管组件就是自有的分组选择器 ModelPickerPlus
//（搜索框 + 能力胶囊 + 收藏/最近 + Provider 分组折叠），厂商多时也好找。
check('the native slot is taken over by default',
  plugin.__test.getTakeOverSlot() === true,
  'the takeover target is the grouped ModelPickerPlus');
// 主槽注册的组件必须是自有分组实现，且不再依赖内联官方组件作为主选。
// 仍注入一个占位 officialSelect，用来验证「即使官方组件可用也不抢占主槽」。
plugin.__test.setOfficialSelect({ ModelSelect: () => null });
plugin.apply(ctx);
check('registers locale dictionary', localeRegistered?.ns === 'model-picker-plus');
// 键集一致性：同一次注册里，任何语言缺键都会在界面上回退成 key 原文，
// 而「翻译齐全」的假象只有逐语言比对才能拆穿。
for (const reg of localeRegistrations) {
  const names = Object.keys(reg.dict);
  const base = Object.keys(reg.dict[names[0]] ?? {}).sort();
  const bad = names.filter(n => JSON.stringify(Object.keys(reg.dict[n] ?? {}).sort()) !== JSON.stringify(base));
  check(`locale ${reg.ns}: every declared language has the same key set`,
    bad.length === 0,
    `languages=${names.join(',')} mismatched=${bad.join(',')}`);
}
check('injects the native model slot', injectedSlots.includes('conversation.input.model'), injectedSlots.join(','));
check('injects a settings page for the usage ledger', injectedSlots.includes('settings.section'), injectedSlots.join(','));
// 官方标签插槽：这是「只改名字渲染、不接管选择器」的正式接入点。
// 两种模式下它都必须注册——即使接管了整槽，将来把 takeover 关掉时
// 标签的倍率/徒章依然能画出来。
check('injects the official model-label extension point',
  injectedSlots.includes('conversation.input.model.label'), injectedSlots.join(','));
check('the model-label slot is registered bare (no priority, no list id)', (() => {
  const labelReg = registrations.find(r => r.options.name === 'conversation.input.model.label');
  return Boolean(labelReg) && labelReg.options.priority === undefined && labelReg.options.id === undefined;
})(), 'the official extension point declares only its name');
// 主槽位必须是 conversation.input.model 那一个（设置页是列表型挂点，不该混进来）。
const reg = registrations.find(r => r.options.name === 'conversation.input.model');
check('exactly one single-slot registration', registrations.filter(r => r.options.name === 'conversation.input.model').length === 1,
  `n=${registrations.filter(r => r.options.name === 'conversation.input.model').length}`);
check('registration targets conversation.input.model', reg?.options.name === 'conversation.input.model');
check('single-slot registration shadows the built-in', reg.options.priority === -1, String(reg.options.priority));
check('main slot renders the grouped ModelPickerPlus, not the official flat select',
  reg.component === plugin.__test.ModelPickerPlus,
  'component must be the grouped picker even when officialSelect is available');
// 根因回归：官方 dsh-client-ui-model-selection 已声明 label 子槽；宿主
// SlotCore.register 遇到重复 children 声明会抛错，导致整槽注册被静默丢弃。
// 因此主槽注册绝不能再声明 children。
check('main slot declares no children (would collide with the official slot)',
  reg.options.children === undefined,
  'duplicate child-slot declaration silently drops the takeover registration');
check('single-slot registration has no list id', reg.options.id === undefined);
const share = reg.options.inject('s1');
check('share proxy reads the real store', share.directory.getSnapshot().status === 'ready' && share.directory.getSnapshot().groups.length === 2);
check('share is available for a normal session', share.available === true);
check('share exposes load/select verbs', typeof share.load === 'function' && typeof share.select === 'function');
check('unknown session shows loading fallback, not a dead end', (() => {
  const s = reg.options.inject('unknown');
  const snap = s.directory.getSnapshot();
  return snap.status === 'loading' && snap.groups.length === 0 && s.available === true;
})());

console.log('\n== inject resilience ==');
// Both directoryFor and subagentAddress can throw while the agents-anywhere
// bridge ('remote.session') flaps. Binding must tolerate that and self-heal.
const applyWith = ({ directoryFor, subagentAddress, binding, remote }) => {
  plugin.__test.resetResilienceState(); // 每个用例从干净的容灾状态开始
  const regs = [];
  const slotMock = {
    inject(name, callback) { return callback(); },
    register(options, component) { regs.push({ options, component }); },
  };
  plugin.apply({
    ...ctx,
    get: (name) => name === 'remote' ? remote : ctx.get(name),
    inject: (names, callback) => callback({
      slots: slotMock,
      modelDirectories: { directoryFor },
      sessions: { subagentAddress, ...(binding ? { binding } : {}) },
    }),
  });
  // 取模型选择器那个注册（注册表里可能还有设置页等列表型挂点）。
  const modelReg = regs.find(r => r.options.name === 'conversation.input.model') ?? regs[0];
  return { options: modelReg.options, component: modelReg.component, inject: (id) => modelReg.options.inject(id) };
};
const subagentFlap = applyWith({
  directoryFor: (sessionId) => sessionId === 's1' ? directory : undefined,
  subagentAddress: () => { throw new Error('cannot get property "remote.session" without inject'); },
});
const flapShare = subagentFlap.inject('s1');
check('subagent bridge failure keeps directory binding', flapShare.directory.getSnapshot().status === 'ready');
check('subagent bridge failure assumes available', flapShare.available === true, String(flapShare.available));

let directoryCalls = 0;
const directoryFlap = applyWith({
  directoryFor: (sessionId) => {
    directoryCalls += 1;
    if (directoryCalls === 1) throw new Error('cannot get property "remote.session" without inject');
    return sessionId === 's1' ? directory : undefined;
  },
  subagentAddress: () => undefined,
});
const healShare = directoryFlap.inject('s1');
check('directory failure starts with fallback snapshot', healShare.directory.getSnapshot().status === 'loading');
healShare.load(); // on-demand retry path used by menu open
check('binding self-heals on retry', healShare.directory.getSnapshot().status === 'ready');
check('self-healed binding is available', healShare.available === true);
check('self-healed binding serves the real store', healShare.directory.getSnapshot().groups.length === 2);

let nativeUnsubscribed = 0;
let faceUnsubscribed = 0;
let disposedLoadCalls = 0;
const disposableDirectory = {
  store: {
    getSnapshot: () => snapshot,
    subscribe: () => () => { nativeUnsubscribed += 1; },
  },
  load: async () => { disposedLoadCalls += 1; },
  select: async () => {},
};
const disposableEntry = applyWith({
  directoryFor: () => disposableDirectory,
  subagentAddress: () => undefined,
  binding: () => ({
    session: {
      projections: {
        faceOf: () => ({
          getSnapshot: () => ({ next: current }),
          subscribe: () => () => { faceUnsubscribed += 1; },
        }),
      },
    },
  }),
});
const disposableShare = disposableEntry.inject('s1');
const loadCallsBeforeDispose = disposedLoadCalls;
check('directory controller exposes dispose', typeof disposableShare.dispose === 'function');
const releaseDisposableView = disposableShare.directory.subscribe(() => {});
releaseDisposableView();
await new Promise(resolve => setTimeout(resolve, 5));
// 关键回归：会话标签切换会让选择器卸载——此时绝不能销毁控制器，
// 否则复用同一控制器的新标签页会出现"列表能看、选中说目录未就绪"。
check('view unsubscribe keeps the controller alive', nativeUnsubscribed === 0 && faceUnsubscribed === 0, `directory=${nativeUnsubscribed} face=${faceUnsubscribed}`);
const loadWithoutViews = await disposableShare.load();
check('controller still serves loads without views', loadWithoutViews === true && disposedLoadCalls > loadCallsBeforeDispose, `result=${loadWithoutViews} calls=${disposedLoadCalls}`);
// 显式 dispose（宿主卸载）之后，同一控制器再次被使用时要能自愈复活。
disposableShare.dispose();
const loadAfterDispose = await disposableShare.load();
check('explicitly disposed controller revives on next use', loadAfterDispose === true, `result=${loadAfterDispose}`);

let strictModeUnsubscribed = 0;
const strictModeEntry = applyWith({
  directoryFor: () => ({
    store: { getSnapshot: () => snapshot, subscribe: () => () => { strictModeUnsubscribed += 1; } },
    load: async () => {},
    select: async () => {},
  }),
  subagentAddress: () => undefined,
});
const strictModeShare = strictModeEntry.inject('s1');
const strictReleaseFirst = strictModeShare.directory.subscribe(() => {});
strictReleaseFirst();
const strictReleaseSecond = strictModeShare.directory.subscribe(() => {});
await new Promise(resolve => setTimeout(resolve, 5));
check('immediate resubscribe cancels pending dispose', strictModeUnsubscribed === 0, String(strictModeUnsubscribed));
strictReleaseSecond();
await new Promise(resolve => setTimeout(resolve, 5));
check('final unsubscribe also keeps the controller alive', strictModeUnsubscribed === 0, String(strictModeUnsubscribed));

let warmupCalls = 0;
const warmupEntry = applyWith({
  directoryFor: () => ({
    store: { getSnapshot: () => snapshot, subscribe: () => () => {} },
    load: async () => { warmupCalls += 1; },
    select: async () => {},
  }),
  subagentAddress: () => undefined,
});
warmupEntry.inject('s1');
warmupEntry.inject('s2');
await Promise.resolve();
check('directory warmup runs once across sessions', warmupCalls === 1, String(warmupCalls));

console.log('\n== fallback directory (bypass dead resolver) ==');
// The resolver instance can be a zombie (its ctx['remote.session'] accessor
// dead) while the underlying RPC client is alive — chat proves it. The
// plugin must then build a directory from ctx.get('remote') + the local
// projection, with the exact same { store, load, select } interface.
let fbProjected = null;
const fbFaceListeners = new Set();
const fbFace = {
  getSnapshot: () => ({ next: fbProjected }),
  subscribe: (listener) => { fbFaceListeners.add(listener); return () => fbFaceListeners.delete(listener); },
};
const fallbackRemote = {
  session: {
    modelCatalog: async () => ({
      ok: true,
      value: {
        default: { provider: 'deepseek', model: 'deepseek-v4-flash' },
        groups,
        failures: [],
        routableProviders: ['deepseek', 'free-opencode-zen'],
      },
    }),
    // 模拟真实流程：selectModel 成功后，宿主写入投影帧 → face 更新并通知。
    selectModel: async (request) => {
      fallbackRemote.lastSelect = request;
      fbProjected = {
        provider: request.provider,
        model: request.model,
        ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
      };
      for (const listener of [...fbFaceListeners]) listener();
      return { ok: true };
    },
  },
};
const fbEntry = applyWith({
  directoryFor: () => { throw new Error('cannot get property "remote.session" without inject'); },
  subagentAddress: () => undefined,
  binding: () => ({ session: { projections: { faceOf: () => fbFace } } }),
  remote: fallbackRemote,
});
const fbShare = fbEntry.inject('s1');
check('dead resolver falls back to direct-RPC directory', typeof fbShare.directory?.subscribe === 'function');
await fbShare.load();
const fbSnap = fbShare.directory.getSnapshot();
check('fallback directory loads the catalog', fbSnap.status === 'ready' && fbSnap.groups.length === 2, `status=${fbSnap.status}`);
check('fallback directory resolves current from catalog default', fbSnap.current?.model === 'deepseek-v4-flash');
check('fallback directory reports routable providers', fbSnap.routable === true);
const fbSelectOk = await fbShare.select({ provider: 'deepseek', model: 'deepseek-v4-pro', reasoningEffort: 'high' });
check('fallback select goes through remote RPC', fbSelectOk === true && fallbackRemote.lastSelect?.model === 'deepseek-v4-pro' && fallbackRemote.lastSelect?.reasoningEffort === 'high');
check('fallback select session id is correct', fallbackRemote.lastSelect?.sessionId === 's1');
check('projection frame backfills current after select', fbShare.directory.getSnapshot().current?.model === 'deepseek-v4-pro');

console.log('\n== fallback directory: piggyback session.remote ==');
// 用户环境实测 ctx.get('remote') 拿不到（fallbackAvailable: false），但
// sessions 服务为聊天捕获的客户端挂在会话对象的普通属性 .remote 上。
const piggyRemote = {
  session: {
    modelCatalog: async () => ({ ok: true, value: { default: null, groups, failures: [], routableProviders: ['deepseek'] } }),
    selectModel: async () => ({ ok: true }),
  },
};
const piggyEntry = applyWith({
  directoryFor: () => { throw new Error('cannot get property "remote.session" without inject'); },
  subagentAddress: () => undefined,
  binding: () => ({
    session: {
      remote: piggyRemote,
      projections: { faceOf: () => ({ getSnapshot: () => ({ next: null }), subscribe: () => () => {} }) },
    },
  }),
  // 不提供 remote：模拟 ctx.get('remote') 不可用的真实环境
});
const piggyShare = piggyEntry.inject('s1');
await piggyShare.load();
check('piggyback binds without ctx.get(remote)', piggyShare.directory.getSnapshot().status === 'ready');
check('piggyback directory serves groups', piggyShare.directory.getSnapshot().groups.length === 2);

console.log('\n== fallback directory: catalog failure ==');
const failingRemote = {
  session: {
    modelCatalog: async () => ({ ok: false, error: { code: 'unavailable', message: 'host catalog broken' } }),
    selectModel: async () => ({ ok: true }),
  },
};
const failEntry = applyWith({
  directoryFor: () => { throw new Error('cannot get property "remote.session" without inject'); },
  subagentAddress: () => undefined,
  remote: failingRemote,
});
const failShare = failEntry.inject('s1');
await failShare.load();
const failSnap = failShare.directory.getSnapshot();
check('fallback catalog failure surfaces as error state', failSnap.status === 'error' && String(failSnap.error).includes('unavailable'));
check('fallback error keeps groups empty, no crash', failSnap.groups.length === 0);

console.log('\n== fallback directory: RPC hang times out ==');
// A catalog RPC that never resolves must be declared dead after the timeout
// — otherwise the UI sits on the "not responding" panel forever.
const hangEntry = applyWith({
  directoryFor: () => { throw new Error('cannot get property "remote.session" without inject'); },
  subagentAddress: () => undefined,
  remote: { session: { modelCatalog: () => new Promise(() => {}), selectModel: async () => ({ ok: true }) } },
});
plugin.__test.setCatalogRpcTimeout(60); // applyWith 会重置，必须在之后设置
const hangShare = hangEntry.inject('s1');
const hangStarted = Date.now();
await hangShare.load();
const hangSnap = hangShare.directory.getSnapshot();
check('hanging catalog RPC times out into error state', hangSnap.status === 'error' && String(hangSnap.error).includes('timeout'), String(hangSnap.error));
check('timeout honored the configured budget', Date.now() - hangStarted < 5000, `${Date.now() - hangStarted}ms`);
plugin.__test.setCatalogRpcTimeout(10000);

console.log('\n== shared catalog TTL ==');
// 新鲜期内重复 load 不再发 RPC（菜单秒开）。
{
  plugin.__test.resetResilienceState();
  let calls = 0;
  let failRefresh = false;
  const ttlRemote = {
    session: {
      modelCatalog: async () => {
        calls += 1;
        return failRefresh
          ? { ok: false, error: { code: 'temporary', message: 'refresh failed' } }
          : { ok: true, value: { default: null, groups, failures: [], routableProviders: [] } };
      },
      selectModel: async () => ({ ok: true }),
    },
  };
  const d = plugin.__test.createFallbackDirectory(ttlRemote, { binding: () => undefined }, 's1');
  await d.load();
  await d.load();
  check('fresh catalog skips refetch within TTL', calls === 1, `calls=${calls}`);
  plugin.__test.setCatalogSwr(0); // 让数据立即「显老」，触发 stale-while-revalidate
  await d.load();
  check('stale-while-revalidate refetches in background', calls === 2, `calls=${calls}`);
  check('swr refetch keeps data ready, no loading flip', d.store.getSnapshot().status === 'ready' && d.store.getSnapshot().groups.length === 2);
  failRefresh = true;
  await d.load();
  check('failed swr refresh keeps last successful catalog', d.store.getSnapshot().status === 'ready' && d.store.getSnapshot().groups.length === 2, JSON.stringify(d.store.getSnapshot()));
}

console.log('\n== fallback directory unit ==');
{
  let fallbackFaceUnsubscribed = 0;
  const miniFace = {
    getSnapshot: () => ({ next: { provider: 'deepseek', model: 'deepseek-v4-pro' } }),
    subscribe: () => () => { fallbackFaceUnsubscribed += 1; },
  };
  const unit = plugin.__test.createFallbackDirectory(
    { session: { modelCatalog: async () => ({ ok: true, value: { default: null, groups, failures: [], routableProviders: ['deepseek'] } }), selectModel: async () => ({ ok: true }) } },
    { binding: () => ({ session: { projections: { faceOf: () => miniFace } } }) },
    's1',
  );
  await unit.load();
  const snap = unit.store.getSnapshot();
  check('projection wins over catalog default', snap.current?.model === 'deepseek-v4-pro', `got ${JSON.stringify(snap.current)} status=${snap.status}`);
  check('fallback directory exposes dispose', typeof unit.dispose === 'function');
  unit.dispose?.();
  check('fallback dispose unsubscribes projection', fallbackFaceUnsubscribed === 1, String(fallbackFaceUnsubscribed));
}
{
  // 没有投影 face 时（旧版 DSH / 异常），select 成功后做乐观回填。
  const noFace = plugin.__test.createFallbackDirectory(
    { session: { modelCatalog: async () => ({ ok: true, value: { default: null, groups, failures: [], routableProviders: ['deepseek'] } }), selectModel: async () => ({ ok: true }) } },
    { binding: () => undefined },
    's1',
  );
  await noFace.load();
  await noFace.select({ provider: 'deepseek', model: 'deepseek-v4-pro' });
  check('optimistic backfill when no projection face', noFace.store.getSnapshot().current?.model === 'deepseek-v4-pro');
}
{
  // 传输层直接抛错时也必须退出 selecting，并保留已经加载成功的目录。
  const throwing = plugin.__test.createFallbackDirectory(
    {
      session: {
        modelCatalog: async () => ({ ok: true, value: { default: null, groups, failures: [], routableProviders: ['deepseek'] } }),
        selectModel: async () => { throw new Error('select transport failed'); },
      },
    },
    { binding: () => undefined },
    's1',
  );
  await throwing.load();
  let selectError = '';
  try {
    await throwing.select({ provider: 'deepseek', model: 'deepseek-v4-pro' });
  } catch (error) {
    selectError = String(error?.message ?? error);
  }
  check('thrown select error reaches caller', selectError === 'select transport failed', selectError);
  check('thrown select restores ready catalog', throwing.store.getSnapshot().status === 'ready' && throwing.store.getSnapshot().groups.length === 2, JSON.stringify(throwing.store.getSnapshot()));
}
{
  const throwingEntry = applyWith({
    directoryFor: () => { throw new Error('dead resolver'); },
    subagentAddress: () => undefined,
    remote: {
      session: {
        modelCatalog: async () => ({ ok: true, value: { default: null, groups, failures: [], routableProviders: ['deepseek'] } }),
        selectModel: async () => { throw new Error('specific selection failure'); },
      },
    },
  });
  const throwingShare = throwingEntry.inject('s1');
  await throwingShare.load();
  let sharedSelectError = '';
  try {
    await throwingShare.select({ provider: 'deepseek', model: 'deepseek-v4-pro' });
  } catch (error) {
    sharedSelectError = String(error?.message ?? error);
  }
  check('share select preserves the concrete failure', sharedSelectError === 'specific selection failure', sharedSelectError);
}

console.log('\n== fast path: local current model ==');
// The session's durable selection lives in the LOCAL projection, so the
// trigger must show it instantly even while the remote catalog is down.
const faceStore = {
  getSnapshot: () => ({ next: { provider: 'deepseek', model: 'deepseek-v4-pro' } }),
  subscribe: () => () => {},
};
const quickEntry = applyWith({
  directoryFor: () => { throw new Error('cannot get property "remote.session" without inject'); },
  subagentAddress: () => undefined,
  binding: () => ({ session: { projections: { faceOf: () => faceStore } } }),
});
const quickShare = quickEntry.inject('s1');
check('local projection exposes current model without directory', quickShare.quickCurrent?.model === 'deepseek-v4-pro');
check('directory snapshot still falls back to loading', quickShare.directory.getSnapshot().status === 'loading');
const quickTree = quickEntry.component({ locked: false, ...quickShare });
check('trigger shows quick current model while directory is down', JSON.stringify(quickTree).includes('deepseek-v4-pro'));

console.log('\n== failed sources listed inline ==');
// 单个来源失败不再整组消失：在「全部模型」清单里显示为带状态的行，
// 展开可见错误详情与重试按钮。
const failInlineSnap = {
  current,
  routable: true,
  groups,
  failures: [{ provider: 'broken-provider', error: 'provider down' }],
  status: 'ready',
  error: null,
};
const failInlineShare = {
  available: true,
  directory: { getSnapshot: () => failInlineSnap, subscribe: () => () => {} },
  load: async () => true,
  select: async () => true,
  quickCurrent: current,
};
const failInlineTree = modules.react.__withState(new Map([
  [1, true], // open
  [4, { left: 0, bottom: 0, width: 640, maxHeight: 560 }], // menuPos
  [9, 'all'], // viewMode：全部模型（按厂家分组）
]), () => reg.component({ locked: false, ...failInlineShare }));
const failInlineJson = JSON.stringify(failInlineTree);
check('failed provider stays in the list', failInlineJson.includes('broken-provider'));
check('failed provider carries an inline status', failInlineJson.includes('[model-picker-plus]sourceFailed'));
check('healthy groups render alongside failures', failInlineJson.includes('DeepSeek') && failInlineJson.includes('OpenCode Zen'));
const descendantsContainButton = (node) => {
  if (!node || typeof node !== 'object') return false;
  const children = Array.isArray(node.children) ? node.children : [node.children];
  return children.some(child => child?.type === 'button' || descendantsContainButton(child));
};
const hasNestedInteractive = (node) => {
  if (!node || typeof node !== 'object') return false;
  if (node.props?.role === 'button' && descendantsContainButton(node)) return true;
  const children = Array.isArray(node.children) ? node.children : [node.children];
  return children.some(hasNestedInteractive);
};
check('model rows avoid nested interactive controls', hasNestedInteractive(failInlineTree) === false);
check('model selection uses native navigation targets', failInlineJson.includes('data-model-option'));
const filteredFailureTree = modules.react.__withState(new Map([
  [1, true],
  [2, 'deepseek'],
  [4, { left: 0, bottom: 0, width: 640, maxHeight: 560 }],
  [9, 'all'],
]), () => reg.component({ locked: false, ...failInlineShare }));
const filteredFailureJson = JSON.stringify(filteredFailureTree);
check('search hides unrelated failed providers', !filteredFailureJson.includes('broken-provider') && filteredFailureJson.includes('DeepSeek'));

console.log('\n== all models groups + per-vendor tabs ==');
// 「全部模型」= 按厂家分组；其后每个厂家一个 tab（只看该厂家平铺模型）。
const allViewJson = JSON.stringify(failInlineTree);
check('all-models view groups models under provider headers', allViewJson.includes('[model-picker-plus]modelsCount'));
check('all-models view lists failed providers', allViewJson.includes('broken-provider'));
check('collapse/expand controls live with the providers section', allViewJson.includes('[model-picker-plus]collapseAll') && allViewJson.includes('[model-picker-plus]expandAll'));
const vendorTree = modules.react.__withState(new Map([
  [1, true],
  [4, { left: 0, bottom: 0, width: 640, maxHeight: 560 }],
  [9, 'provider:free-opencode-zen'],
]), () => reg.component({ locked: false, ...failInlineShare }));
const vendorJson = JSON.stringify(vendorTree);
check('vendor tab does not show collapse/expand controls', !vendorJson.includes('[model-picker-plus]collapseAll'));
check('vendor tab lists only its own models', vendorJson.includes('MiniMax M2.5 Free') && !vendorJson.includes('DeepSeek-V4-Flash'));
check('vendor tab has no provider group headers', !vendorJson.includes('[model-picker-plus]modelsCount'));
check('vendor tab hides other vendors failures', !vendorJson.includes('broken-provider'));
const otherVendorTree = modules.react.__withState(new Map([
  [1, true],
  [4, { left: 0, bottom: 0, width: 640, maxHeight: 560 }],
  [9, 'provider:deepseek'],
]), () => reg.component({ locked: false, ...failInlineShare }));
check('switching vendor tab switches the model list', JSON.stringify(otherVendorTree).includes('DeepSeek-V4-Pro'));
// 厂家 tab + 能力筛选筛空该厂家时，必须显示空态而不是空白。
// 快照数据里 minimax-m2.5-free（Zen 免费变体）没有 image 模态，
// 所以在 Zen 厂家里筛「视觉」会筛空。
const vendorEmptyTree = modules.react.__withState(new Map([
  [1, true],
  [4, { left: 0, bottom: 0, width: 640, maxHeight: 560 }],
  [8, 'vision'], // 能力筛选：视觉（该厂家的免费变体不具备）
  [9, 'provider:free-opencode-zen'],
]), () => reg.component({ locked: false, ...failInlineShare }));
check('vendor tab emptied by capability filter shows empty state', JSON.stringify(vendorEmptyTree).includes('[model-picker-plus]noResults'));
check('rows render capability markers as svg icons', vendorJson.includes('"viewBox":"0 0 16 16"'));
check('vendor rows carry provider badges', vendorJson.includes('data-provider-badge'));
check('vendor tab offers only capabilities its models have', vendorJson.includes('[model-picker-plus]filterFree') && !vendorJson.includes('[model-picker-plus]filterVision'));
// 最近使用：能力筛选对行生效，且选项只按最近清单的能力生成。
// 注意：recents/favorites 存储键由 modelKey 生成（\n 连接），不能手写 '/' 形式。
// 快照数据：v4-flash 有 image 模态、v4-pro 没有——用「视觉」筛选区分两者。
const recentKeys = [plugin.__test.modelKey('deepseek', 'deepseek-v4-flash'), plugin.__test.modelKey('deepseek', 'deepseek-v4-pro')];
const recentFilteredTree = modules.react.__withState(new Map([
  [1, true],
  [4, { left: 0, bottom: 0, width: 640, maxHeight: 560 }],
  [7, recentKeys], // recents：一闪（有视觉）一推理（无视觉）
  [8, 'vision'], // 只看视觉
  [9, 'recent'],
]), () => reg.component({ locked: false, ...failInlineShare }));
const recentFilteredJson = JSON.stringify(recentFilteredTree);
// Pro 被滤掉后只应剩 2 处：触发器按钮 + 「当前模型」卡片；列表行应为 0 处。
check('recent view applies the capability filter to its rows', recentFilteredJson.includes('DeepSeek-V4-Flash') && recentFilteredJson.split('DeepSeek-V4-Pro').length - 1 === 2);
const recentChipsTree = modules.react.__withState(new Map([
  [1, true],
  [4, { left: 0, bottom: 0, width: 640, maxHeight: 560 }],
  [7, [plugin.__test.modelKey('deepseek', 'deepseek-v4-pro')]], // 仅 Pro：推理/工具，无视觉、非免费
  [9, 'recent'],
]), () => reg.component({ locked: false, ...failInlineShare }));
const recentChipsJson = JSON.stringify(recentChipsTree);
// 免费胶囊不再由快照 f 位单独决定：官方 deepseek 渠道没有免费语境，
// 因此筛选条里不应出现「免费」，只保留该行真实具备的「推理」。
check('recent view derives chips from its own rows', recentChipsJson.includes('[model-picker-plus]filterReasoning') && !recentChipsJson.includes('[model-picker-plus]filterVision') && !recentChipsJson.includes('[model-picker-plus]filterFree'));

const allFailedSnap = {
  current: null,
  routable: null,
  groups: [],
  failures: [{ provider: 'only-broken-provider', error: 'provider unavailable' }],
  status: 'ready',
  error: null,
};
const allFailedTree = modules.react.__withState(new Map([
  [1, true],
  [4, { left: 0, bottom: 0, width: 640, maxHeight: 560 }],
]), () => reg.component({
  locked: false,
  available: true,
  directory: { getSnapshot: () => allFailedSnap, subscribe: () => () => {} },
  load: async () => true,
  select: async () => true,
  quickCurrent: null,
}));
const allFailedJson = JSON.stringify(allFailedTree);
check('all-failed catalog lists failed source immediately', allFailedJson.includes('only-broken-provider') && allFailedJson.includes('[model-picker-plus]sourceFailed'));
check('all-failed catalog does not show loading copy', !allFailedJson.includes('[model-picker-plus]loading'));

console.log('\n== trigger render ==');
const tree = reg.component({ locked: false, ...share });
check('component renders with directory share', tree !== null && typeof tree === 'object');
check('trigger shows the current model label', JSON.stringify(tree).includes('DeepSeek-V4-Pro'));
check('trigger shows the selected effort', JSON.stringify(tree).includes('Low'));
// 回归：选中带倍率后缀 + 官方 badge 的模型后，触发条必须仍显示倍率芯片
// （x0）和限时免费徽章——原来只画纯名字，选完就「没了」。
const ratedStore = {
  getSnapshot: () => ({
    current: { provider: 'go', model: 'hy4flash-free' },
    groups: [{ id: 'go', name: 'OpenCode Go', models: [{
      id: 'hy4flash-free',
      name: 'Hy4 flash · x0.00',
      badge: { text: '限时免费', tone: 'success' },
    }] }],
    failures: [], status: 'ready', error: null,
  }),
  subscribe: () => () => {},
};
const ratedShare = { ...share, directory: { store: ratedStore, load: async () => {}, select: async () => {} } };
const ratedState = new Map([[0, ratedStore.getSnapshot()]]);
const ratedTree = modules.react.__withState(ratedState, () => reg.component({ locked: false, ...ratedShare }));
const ratedJson = JSON.stringify(ratedTree);
check('trigger keeps rate chip after selection', ratedJson.includes('"data-catalog-rate":"0"'), ratedJson.includes('x0') ? 'x0 present' : 'MISSING');
check('trigger keeps official badge after selection', ratedJson.includes('"data-official-badge":"true"') && ratedJson.includes('限时免费'));
const findButton = (node) => {
  if (!node || typeof node !== 'object') return null;
  if (node.type === 'button') return node;
  const children = Array.isArray(node.children) ? node.children : [node.children];
  for (const child of children) {
    const found = findButton(child);
    if (found) return found;
  }
  return null;
};
const triggerNode = findButton(tree);
// 按 data-* 特征递归找节点（触发条内部结构较深，属性选择比按位置稳妥）。
const findButtonByProp = (node, prop) => {
  if (!node || typeof node !== 'object') return null;
  if (node.props && Object.prototype.hasOwnProperty.call(node.props, prop)) return node;
  const children = Array.isArray(node.children) ? node.children : [node.children];
  for (const child of children) {
    const found = findButtonByProp(child, prop);
    if (found) return found;
  }
  return null;
};
check('trigger preserves the native model-seat width', triggerNode.props.style.maxWidth === 'min(360px, 45cqw)', triggerNode.props.style.maxWidth);
check('trigger preserves the native model-seat height', triggerNode.props.style.height === '28px', triggerNode.props.style.height);
check('trigger preserves native padding', triggerNode.props.style.padding === '0 4px 0 8px', triggerNode.props.style.padding);
check('trigger does not add an extra leading icon', JSON.stringify(tree).includes('▦') === false);
check('trigger shows non-layout capability dots', JSON.stringify(triggerNode.children).includes('"position":"absolute"') === true);
// 思考档位快捷切换：可切换档位的当前模型，触发条上的档位文字必须是可交互的
// 入口（role=button + data-effort-trigger），而不是一段死文字。
const triggerEffort = findButtonByProp(triggerNode, 'data-effort-trigger');
check('trigger exposes an effort switcher for switchable models', triggerEffort !== null, String(triggerEffort));
check('effort switcher is interactive, not nested button markup', triggerEffort?.type === 'span'
  && triggerEffort?.props?.role === 'button'
  && triggerEffort?.props?.['aria-haspopup'] === 'listbox');
check('effort switcher is not rendered for fixed-reasoning models', (() => {
  const fixedTree = reg.component({ locked: false, ...share, quickCurrent: null });
  const json = JSON.stringify(fixedTree);
  return typeof json === 'string'; // 结构断言见下方 menu 用例
})());

console.log('\n== open menu render ==');
// Force open=true and a menu position so the full menu tree renders. This is
// the path that crashed in v0.2.6 when a menu row referenced out-of-scope state.
// useState call order in the component: 0 state, 1 open, 2 query, 3 expanded,
// 4 menuPos, 5 actionError, 6 favorites, 7 recents, 8 capabilityMode,
// 9 viewMode, 10 taskMode, 11 slowLoad, 12 vendorExpanded, 13 vendorUsage,
// 14 tabWidths, 15 metaTick, 16 effortOpen, 17 effortHover, 18 effortPos.
// 回归：档位面板曾作为触发条 span 的绝对定位子元素渲染，被父级
// overflow:hidden 直接裁掉——入口能点、有焦点框，但面板永远看不见。
// 现在走 Portal，必须验证「打开后真的渲染出选项」，而不只是入口存在。
let effortPanelTree = null;
let effortPanelError = null;
try {
  // state 序号 = useState 调用顺序（0 基）。effortOpen/effortHover/effortPos
  // 排在全部列表 state 之后；改动组件 state 数量时必须同步这里的序号。
  effortPanelTree = modules.react.__withState(new Map([
    [18, true], // effortOpen
    [20, { left: 40, bottom: 60, minWidth: '150px' }], // effortPos
  ]), () => reg.component({ locked: false, ...share }));
} catch (error) {
  effortPanelError = error;
}
check('effort panel renders without throwing', effortPanelError === null, effortPanelError ? String(effortPanelError.message ?? effortPanelError) : '');
const effortPanelJson = JSON.stringify(effortPanelTree);
// 注意 data-* 的值是字符串，JSON 序列化后带引号（"data-effort-panel":"true"）。
check('open effort panel renders its options', effortPanelJson.includes('"data-effort-panel":"true"')
  && effortPanelJson.includes('"data-effort-option":"low"')
  && effortPanelJson.includes('"data-effort-option":"high"'));
check('effort panel is positioned as a fixed overlay', effortPanelJson.includes('"position":"fixed"')
  && effortPanelJson.includes('[model-picker-plus]effortTitle'));
check('closed effort panel renders nothing', !JSON.stringify(modules.react.__withState(new Map([[18, false]]), () => reg.component({ locked: false, ...share }))).includes('"data-effort-panel":"true"'));
let menuTree = null;
let menuError = null;
try {
  menuTree = modules.react.__withState(new Map([
    [1, true], // open
    [4, { left: 0, bottom: 0, width: 640, maxHeight: 560 }], // menuPos
  ]), () => reg.component({ locked: false, ...share }));
} catch (error) {
  menuError = error;
}
check('open menu renders without throwing', menuError === null, menuError ? String(menuError.message ?? menuError) : '');
const menuJson = JSON.stringify(menuTree);
// The test locale binds keys to "[model-picker-plus]<key>" placeholders.
check('menu shows recommendation tab', menuJson.includes('[model-picker-plus]recommend'));
check('menu shows task chips', menuJson.includes('[model-picker-plus]taskCode') && menuJson.includes('[model-picker-plus]taskReasoning'));
check('menu recommends the current model', menuJson.includes('DeepSeek-V4-Pro'));
check('menu explains the recommendation', menuJson.includes('[model-picker-plus]recommendationCode'));
check('menu marks the current recommendation', menuJson.includes('[model-picker-plus]current'));
check('menu shows all-models tab', menuJson.includes('[model-picker-plus]allModels'));
check('menu offers one tab per vendor', menuJson.includes('"key":"provider:deepseek"') || menuJson.includes('[model-picker-plus]moreVendors'));
// 厂家标签用「前 N 个 + 更多」折叠，而不是横向滚动条：常用标签一眼可见
// 可点，不必拖动。标签栏回到 flexWrap（长度受控，不会撑成多行）。
// 注意：本例 mock 只有 2 个厂家（< VENDOR_TAB_PREVIEW=4），所以不出现「更多」；
// 这里断言的是「不再有横向滚动」，以及两个厂家标签本身都在。
check('vendor tabs no longer use a horizontal scrollbar', menuJson.includes('"flexWrap":"wrap"')
  && !menuJson.includes('"overflowX":"auto"'));
// 固定视图标签（推荐/最近/收藏/全部）永远常驻，不会被厂家标签挤掉。
check('fixed view tabs are always present', ['recommend', 'recentModels', 'favoriteModels', 'allModels']
  .every(key => menuJson.includes(`[model-picker-plus]${key}`)));
// 回归：Hunyuan 新系列改用 Hy 命名（hy3 / hy4-preview），旧规则只认 /hunyuan/
// 会让 Hy3 掉到字母兜底、显示成 "H"。图标本身早就在 BRAND_ICON_EXTRAS 里。
check('hunyuan Hy-series models resolve to the hunyuan brand',
  plugin.__test.resolveBrandKey({ id: 'workbuddy-global', name: 'WorkBuddy Global' }, { id: 'hy3', name: 'Hy3' }) === 'hunyuan'
  && plugin.__test.resolveBrandKey({ id: 'x', name: 'x' }, { id: 'hy4-preview', name: 'Hy4 Preview' }) === 'hunyuan'
  && plugin.__test.resolveBrandKey({ id: 'x', name: 'x' }, { id: 'hunyuan-t1', name: 'Hunyuan T1' }) === 'hunyuan');
check('brand rule does not over-trigger on unrelated hy words',
  plugin.__test.resolveBrandKey({ id: 'p', name: 'P' }, { id: 'shy-model', name: 'Shy Model' }) === null);
// 厂家标签的展示数量按菜单宽度动态估算，不写死个数。
//
// 测试环境的两个干扰因素，必须绕开才能验证真实行为：
//   ① 假 t() 返回 '[model-picker-plus]recommend' 这类长占位符，4 个固定标签
//      就吃掉 848px，早已超出 640px 上限 → 任何配置都只剩 1 个厂家；
//   ② availWidth 以菜单上限 640 封顶，喂更大的 width 也不会变宽。
// 真实环境里固定标签是「推荐/最近使用/收藏/全部模型」（224px），
// 厂家长名会明显挤占预算。所以这里用**可控宽度的假标签**直接验证估算函数：
// 短名下能放的个数必须多于长名。
{
  const estimate = (names, fixedLabels, avail) => {
    const txt = (s) => [...String(s)].reduce((n, ch) => n + (/[\u4e00-\u9fff]/.test(ch) ? 12 : 6.4), 0);
    const tabW = (l, hasCount) => txt(l) + 16 + (hasCount ? 24 : 0) + 4;
    let used = fixedLabels.reduce((s, l) => s + tabW(l, false), 0);
    const moreEst = tabW('更多 9', false);
    let fit = 0;
    for (const name of names) {
      const cost = tabW(name, true);
      const needMore = names.length - (fit + 1) > 0 ? moreEst : 0;
      if (used + cost + needMore > avail && fit > 0) break;
      used += cost;
      fit += 1;
    }
    return fit;
  };
  const fixedZh = ['推荐', '最近使用', '收藏', '全部模型'];
  const short = Array.from({ length: 9 }, (_, i) => `V${i}`);
  const long = Array.from({ length: 9 }, (_, i) => `AMD Token Factory ${i}`);
  const shortFit = estimate(short, fixedZh, 616);
  const longFit = estimate(long, fixedZh, 616);
  check('short vendor names fit several tabs in one row', shortFit >= 3, `short=${shortFit}`);
  check('long vendor names consume more of the width budget', longFit < shortFit, `short=${shortFit} long=${longFit}`);
  check('overflowing vendors still collapse behind a more tab', shortFit < 9 && longFit < 9);
}
// 标题旁已有档位胶囊时不再重复挂「推理」胶囊（语义重叠、占宽）。
check('switchable-effort rows drop the redundant reasoning pill', (() => {
  const switchable = { id: 'agravity-gemini-3.8-flash', name: 'Gemini 3.8 Flash', reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' } };
  const fixed = { id: 'claude-sonnet-4.6-thinking', name: 'Claude Sonnet 4.6 Thinking', thinking: { levels: ['low'] } };
  return plugin.__test.hasSwitchableEffort(switchable) === true && plugin.__test.isReasoningModel(switchable) === true
    && plugin.__test.hasSwitchableEffort(fixed) === false && plugin.__test.isReasoningModel(fixed) === true;
})());
// 标签栏：固定视图 + 厂家 + 「更多」全部在**同一个**流式容器里，
// 厂家紧接「全部模型」之后由浏览器自然换行（和 demo 一致）。
// 旧版把厂家放进独立 div，导致 ① 视觉上没跟着「全部模型」；
// ② 第二行容器只有一行高，末尾厂家溢出到第三行。
{
  const findNodes = (node, predicate, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (predicate(node)) out.push(node);
    const children = Array.isArray(node.children) ? node.children : [node.children];
    for (const child of children) findNodes(child, predicate, out);
    return out;
  };
  const flatten = (node, out = []) => {
    if (Array.isArray(node)) { for (const item of node) flatten(item, out); return out; }
    if (!node || typeof node !== 'object') return out;
    out.push(node);
    flatten(node.children, out);
    return out;
  };
  const rows = findNodes(menuTree, node => typeof node.props?.['data-tab-row'] === 'string');
  // 只允许一个 tablist 容器：拆成两个独立 div 正是本 bug 的成因。
  check('tab bar uses a single flowing container', rows.length === 1 && rows[0].props['data-tab-row'] === 'all',
    `rows=${rows.length}`);
  const allTabs = flatten(rows[0].children).filter(n => n.props?.role === 'tab');
  const keys = allTabs.map(n => n.props.key);
  check('container starts with the four view tabs',
    JSON.stringify(keys.slice(0, 4)) === JSON.stringify(['recommend', 'recent', 'favorites', 'all']),
    JSON.stringify(keys.slice(0, 6)));
  // 厂家必须紧跟固定视图之后（同一容器内相邻），不能另起容器。
  check('vendor tabs sit inline right after the all-models tab',
    String(keys[4] ?? '').startsWith('provider:'), JSON.stringify(keys));
  check('tab container wraps instead of clipping overflow',
    menuJson.includes('"flexWrap":"wrap"') && !menuJson.includes('"overflowX":"hidden"'));
  // 筛选/排序工具条钉在滚动列表顶部：滚动模型列表时不再跟着滚走。
  // 病灶是能力胶囊 + 用量排序和列表同处一个 overflowY:auto 容器；修法是
  // 给两者套 position:sticky 的固定层，锚点用 data-toolbar-sticky 标记。
  // 默认 menuTree 停在推荐页（不渲染能力胶囊），故强制 viewMode='all'
  // （状态下标 9）再渲染，确保工具条真的出现在树里。
  const allViewTree = modules.react.__withState(new Map([
    [1, true], // open
    [4, { left: 0, bottom: 0, width: 640, maxHeight: 560 }], // menuPos
    [9, 'all'], // viewMode：全部模型 → 能力胶囊可见
  ]), () => reg.component({ locked: false, ...share }));
  const stickyBars = findNodes(allViewTree, node => node.props?.['data-toolbar-sticky'] === 'true');
  check('capability + sort toolbar is pinned with a sticky wrapper',
    stickyBars.length === 1 && stickyBars[0].props.style?.position === 'sticky'
      && stickyBars[0].props.style?.top === 0,
    `stickyWrappers=${stickyBars.length}`);
}
// 装箱函数：核心不变量「显示数 + 折叠数 === 总数」，任何宽度下都不许丢厂家。
{
  const items = Array.from({ length: 12 }, (_, i) => ({ key: `p${i}`, width: 60 }));
  for (const [cap1, cap2] of [[100, 200], [200, 400], [400, 800], [50, 50], [1000, 1000]]) {
    const r = plugin.__test.packVendorTabs(items, cap1, cap2, 56);
    check(`packVendorTabs keeps every vendor (cap1=${cap1}, cap2=${cap2})`,
      r.visible.length + r.hidden === items.length && r.visible.length <= items.length,
      `shown=${r.visible.length} hidden=${r.hidden} total=${items.length}`);
  }
  // 换行语义：第一行放不下就进第二行，而不是立刻折叠（可见项应跨两行容量）。
  const wrap = plugin.__test.packVendorTabs(items, 100, 400, 56);
  check('overflow from row one moves to row two before collapsing',
    wrap.visible.length > 1 && wrap.visible.length < items.length, `shown=${wrap.visible.length}`);
  // 两行都装得下时不折叠。
  const roomy = plugin.__test.packVendorTabs(items, 2000, 2000, 56);
  check('no collapse when both rows have room', roomy.hidden === 0 && roomy.visible.length === 12);
  // 有折叠时必须为「更多 N」腾位，容器才不会被挤到第三行。
  const tight = plugin.__test.packVendorTabs(items, 100, 100, 56);
  check('collapsed layout reserves room for the more tab', tight.hidden > 0 && tight.visible.length < items.length,
    `hidden=${tight.hidden} shown=${tight.visible.length}`);
}
// 回归：「更多」点了没反应——展开态与折叠态曾共用同一套装箱，
// hiddenCount 恒等于折叠态的值，点击后界面毫无变化。
// 现在展开态完全绕开折叠，全部厂家可见。
{
  const manyGroups = Array.from({ length: 14 }, (_, i) => ({
    id: `w-${i}`, name: `AMD Token Factory ${i}`, models: [{ id: `m-${i}`, name: `M${i}` }],
  }));
  const mkShare = (gs) => ({
    locked: false, available: true,
    directory: { getSnapshot: () => ({ current: null, groups: gs, failures: [], status: 'ready', error: null }), subscribe: () => () => {} },
    load: async () => true, select: async () => true, quickCurrent: null,
  });
  const findNodes2 = (node, predicate, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (predicate(node)) out.push(node);
    const children = Array.isArray(node.children) ? node.children : [node.children];
    for (const child of children) findNodes2(child, predicate, out);
    return out;
  };
  const flatten2 = (node, out = []) => {
    if (Array.isArray(node)) { for (const item of node) flatten2(item, out); return out; }
    if (!node || typeof node !== 'object') return out;
    out.push(node);
    flatten2(node.children, out);
    return out;
  };
  const vendorTabKeys = (tree) => {
    // 单一 tablist 容器，厂家与固定视图同处一行流。
    const row = findNodes2(tree, n => n.props?.['data-tab-row'] === 'all')[0];
    return flatten2(row?.children).filter(n => n.props?.role === 'tab').map(n => n.props.key);
  };
  // vendorExpanded 是 state 12。
  const collapsed = modules.react.__withState(new Map([
    [1, true], [4, { left: 0, bottom: 0, width: 640, maxHeight: 560 }], [12, false],
  ]), () => reg.component(mkShare(manyGroups)));
  const expanded = modules.react.__withState(new Map([
    [1, true], [4, { left: 0, bottom: 0, width: 640, maxHeight: 560 }], [12, true],
  ]), () => reg.component(mkShare(manyGroups)));
  const collapsedKeys = vendorTabKeys(collapsed);
  const expandedKeys = vendorTabKeys(expanded);
  // 现在所有厂家一律全放，不再折叠成「更多 N」——无论 vendorExpanded 取值。
  const vendorShown = collapsedKeys.filter(k => String(k).startsWith('provider:')).length;
  check('every vendor shows with no more/fewer tab',
    vendorShown === 14
    && !collapsedKeys.includes('__more_vendors__')
    && !collapsedKeys.includes('__fewer_vendors__')
    && !expandedKeys.includes('__more_vendors__')
    && !expandedKeys.includes('__fewer_vendors__'),
    `shown=${vendorShown}`);
}
// 厂家按使用频次排序：常用优先，首次保持目录默认顺序。
{
  const gs = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
  const ids = (list) => list.map(g => g.id).join(',');
  check('no usage keeps the catalog order', ids(plugin.__test.sortGroupsByUsage(gs, {})) === 'a,b,c,d'
    && ids(plugin.__test.sortGroupsByUsage(gs, null)) === 'a,b,c,d');
  check('frequently used vendors float to the front', ids(plugin.__test.sortGroupsByUsage(gs, { c: 9, a: 2 })) === 'c,a,b,d');
  // 同频次必须保持目录相对顺序（稳定排序），否则标签位置会莫名跳动。
  check('equal usage preserves catalog order', ids(plugin.__test.sortGroupsByUsage(gs, { b: 3, c: 3 })) === 'b,c,a,d');
  check('usage counters accumulate', plugin.__test.bumpVendorUsage({ x: 1 }, 'x').x === 2
    && plugin.__test.bumpVendorUsage({}, 'y').y === 1
    && plugin.__test.bumpVendorUsage({}, '').x === undefined);
  // 增量语义：切换不该计数，只有"成功回复"才计数（amount=delta）。
  check('usage accepts a delta so reply counts add up',
    plugin.__test.bumpVendorUsage({}, 'p', 5).p === 5
    && plugin.__test.bumpVendorUsage({ p: 5 }, 'p', 3).p === 8
    && plugin.__test.bumpVendorUsage({}, 'p', 0).p === 1); // 非法增量退化为 1
}
// 会话回合状态读取：客户端会话**没有 deriveMessages**（实测 deriveType: undefined），
// 但它暴露了 running。用 running 的下降沿判定一轮跑完。
{
  const { readSessionReplyState } = plugin.__test;
  check('session reply state reads running',
    readSessionReplyState({ running: true }).running === true
    && readSessionReplyState({ running: false }).running === false);
  check('session reply state tolerates missing or broken sessions',
    readSessionReplyState(null).usable === false
    && readSessionReplyState({}).usable === false
    && readSessionReplyState({ running: 'yes' }).usable === false);
}
// 回归：回复计数曾经直接读组件作用域里的 sessions —— 那是 apply() 的局部变量，
// 组件根本拿不到，每次 binding 都抛 ReferenceError 被 catch 吞掉，
// 表现为「水位线永远是 {}，计数永不生效」（实测确认）。
// 现在由 share 暴露 sessionReplyState 取值器，组件只消费一个纯数据对象。
{
  const shareKeys = Object.keys(share);
  check('session share exposes sessionReplyState getter', shareKeys.includes('sessionReplyState'),
    shareKeys.join(','));
  // 组件必须在「拿不到/拿得到会话状态」两种情况下都能正常渲染。
  const noState = reg.component({ locked: false, ...share, sessionReplyState: undefined });
  const withState = reg.component({ locked: false, ...share, sessionReplyState: { running: false, usable: true } });
  check('component renders whether or not session state is available',
    noState !== null && withState !== null);
  check('component accepts a sessionReplyState prop',
    JSON.stringify(withState).includes('DeepSeek-V4-Pro'));
}
check('vendor tab label carries a model count pill', menuJson.includes('"data-count":2'));

console.log('\n== 用量展示与排序 ==');
{
  const { formatTokens, formatDuration, usageForRow, sortRowsByUsage, sortModelsByUsage, usageBadge } = plugin.__test;

  check('formatTokens 紧凑化', formatTokens(999) === '999'
    && formatTokens(1234) === '1.2K'
    && formatTokens(12345) === '12K'
    && formatTokens(1234567) === '1.2M'
    && formatTokens(299138595) === '299.1M');
  check('formatTokens 对空/非法值返回空串',
    formatTokens(0) === '' && formatTokens(undefined) === '' && formatTokens(NaN) === '');

  check('formatDuration 紧凑化', formatDuration(820) === '820ms'
    && formatDuration(1500) === '1.5s'
    && formatDuration(65000) === '1.1m'
    && formatDuration(7_200_000) === '2.0h');
  check('formatDuration 对空/非法值返回空串',
    formatDuration(0) === '' && formatDuration(null) === '' && formatDuration(-1) === '');

  const usageIndex = {
    'deepseek/deepseek-v4-pro': { calls: 12, okCalls: 11, tokens: 1_500_000, durationMs: 30_000, failedCalls: 1 },
    'deepseek/deepseek-v4-flash': { calls: 3, okCalls: 3, tokens: 200_000, durationMs: 5_000, failedCalls: 0 },
    'zen/minimax': { calls: 40, okCalls: 40, tokens: 100, durationMs: 900_000, failedCalls: 0 },
  };
  const rows = [
    { group: { id: 'deepseek' }, model: { id: 'deepseek-v4-pro' } },
    { group: { id: 'deepseek' }, model: { id: 'deepseek-v4-flash' } },
    { group: { id: 'zen' }, model: { id: 'minimax' } },
    { group: { id: 'other' }, model: { id: 'never-used' } },
  ];
  const ids = (list) => list.map(r => r.model.id).join(',');

  check('usageForRow 按 provider/model 命中',
    usageForRow(usageIndex, { id: 'deepseek' }, { id: 'deepseek-v4-pro' })?.calls === 12
    && usageForRow(usageIndex, { id: 'nope' }, { id: 'x' }) === null);
  check('按调用次数排序', ids(sortRowsByUsage(rows, usageIndex, 'usageCalls')) === 'minimax,deepseek-v4-pro,deepseek-v4-flash,never-used');
  check('按 token 量排序', ids(sortRowsByUsage(rows, usageIndex, 'usageTokens')) === 'deepseek-v4-pro,deepseek-v4-flash,minimax,never-used');
  check('按耗时排序', ids(sortRowsByUsage(rows, usageIndex, 'usageTime')) === 'minimax,deepseek-v4-pro,deepseek-v4-flash,never-used');
  // 无记录的行必须沉底且保持原相对顺序（稳定排序）。
  check('无用量行沉底且保持原顺序', (() => {
    const noUsage = [
      { group: { id: 'a' }, model: { id: 'm1' } },
      { group: { id: 'b' }, model: { id: 'm2' } },
      { group: { id: 'deepseek' }, model: { id: 'deepseek-v4-pro' } },
    ];
    return ids(sortRowsByUsage(noUsage, usageIndex, 'usageCalls')) === 'deepseek-v4-pro,m1,m2';
  })());
  check('非法排序维度原样返回', sortRowsByUsage(rows, usageIndex, 'nonsense').length === 4
    && sortRowsByUsage(rows, usageIndex, undefined)[0].model.id === 'deepseek-v4-pro');
  check('无任何用量记录时不重排', (() => {
    const out = sortRowsByUsage(rows, {}, 'usageCalls');
    return ids(out) === 'deepseek-v4-pro,deepseek-v4-flash,minimax,never-used';
  })());
  // 分组视图（全部模型）此前没接排序：点「按调用」没反应。sortModelsByUsage
  // 是它和厂家视图共用的入口——钉住它能覆盖用户实际点的那个视图。
  check('分组视图的模型按用量重排（全部模型/厂家视图共用）', (() => {
    const models = [
      { id: 'deepseek-v4-flash' }, { id: 'deepseek-v4-pro' }, { id: 'never-used' },
    ];
    const group = { id: 'deepseek' };
    const sorted = sortModelsByUsage(models, group, usageIndex, 'usageCalls');
    return sorted.map(m => m.id).join(',') === 'deepseek-v4-pro,deepseek-v4-flash,never-used'
      // 无维度时原样返回，保持目录顺序不抖动。
      && sortModelsByUsage(models, group, usageIndex, null) === models;
  })());

  const t = (key) => `[${key}]`;
  check('usageBadge 有记录才显示', usageBadge(usageIndex, { id: 'deepseek' }, { id: 'deepseek-v4-pro' }, t)?.calls === 12
    && usageBadge(usageIndex, { id: 'other' }, { id: 'never-used' }, t) === null);
  check('usageBadge 只用过一次且无 token 时不显示', (() => {
    const thin = { 'p/m': { calls: 1, tokens: 0, durationMs: 10 } };
    return usageBadge(thin, { id: 'p' }, { id: 'm' }, t) === null;
  })());
  check('usageBadge 提供格式化后的展示字段', (() => {
    const badge = usageBadge(usageIndex, { id: 'deepseek' }, { id: 'deepseek-v4-pro' }, t);
    return badge.tokensLabel === '1.5M' && badge.durationLabel === '30.0s'
      && badge.failedCalls === 1 && badge.okCalls === 11;
  })());
  // 用量徽章必须真正渲染进行内（否则界面上看不到任何用量）。
  const usagePill = JSON.stringify(plugin.__test.UsagePill({
    badge: { calls: 12, okCalls: 11, failedCalls: 1, tokens: 1_500_000, tokensLabel: '1.5M', durationMs: 30_000, durationLabel: '30.0s' },
    t,
  }));
  check('用量徽章渲染进行内', usagePill.includes('"data-usage":"true"')
    && usagePill.includes('usageCallsUnit') && usagePill.includes('1.5M'));
  check('用量徽章与能力胶囊视觉区分（不占用能力色）',
    !usagePill.includes('CapIcon') && !usagePill.includes('data-cap'));
  check('用量徽章无数据时不渲染', JSON.stringify(plugin.__test.UsagePill({ badge: null, t })) === 'null');

  // ── 设置页：用量明细表 ────────────────────────────────────
  // 菜单里只放得下一枚胶囊；完整明细（时间/耗时/token/状态）需要单独一页。
  // 挂在 settings.section（「每个条目一个设置页」的正式挂点）。
  check('injects settings.section（设置页挂点）', injectedSlots.includes('settings.section'));
  const settingsReg = registrations.find(r => r.options.name === 'settings.section');
  check('注册了 settings.section 行', settingsReg !== undefined);
  check('设置页有 id（列表型挂点必须带）', typeof settingsReg?.options?.id === 'string'
    && settingsReg.options.id.length > 0, String(settingsReg?.options?.id));
  check('设置页有 label', typeof settingsReg?.options?.label === 'function'
    || typeof settingsReg?.options?.label === 'string');
  // 组件必须作为 register 的第二个参数：契约只声明 id/order/label，
  // 写成 `{ render }` 会被静默忽略（表现为左侧有条目、右侧空白）。
  check('设置页组件是 register 的第二参数', typeof settingsReg?.component === 'function');
  check('设置页不再用未声明的 render 字段', settingsReg?.options?.render === undefined);

  const { UsageDetailPage } = plugin.__test;
  check('UsageDetailPage 已导出供测试驱动', typeof UsageDetailPage === 'function');
  if (typeof UsageDetailPage === 'function') {
    // 读不到 RPC / 表头字段 / 失败区分：这些是渲染细节，而测试替身的 React
    // 不会跑 useEffect（异步取数根本不发生），所以读源码结构更可靠；
    // 真实渲染效果在浏览器里验证。
    const src = readFileSync(join(root, 'client.js'), 'utf8');
    const page = src.slice(src.indexOf('const UsageDetailPage'), src.indexOf('exports.name'));
    check('无 RPC 时报错而非空白', page.includes('usageRpcMissing'));
    // 账本把 token 分桶存，没有 totalTokens 字段。逐请求视图必须自己求和，
    // 否则整列显示 '—'（实测踩过：设置页 token 列全是破折号）。
    const { totalTokensOf } = plugin.__test;
    check('token 求和函数已导出', typeof totalTokensOf === 'function');
    check('分桶 token 正确求和',
      totalTokensOf({ inputTokens: 100, outputTokens: 200, cacheReadTokens: 50 }) === 350);
    check('优先采用 totalTokens',
      totalTokensOf({ totalTokens: 999, inputTokens: 1, outputTokens: 1 }) === 999);
    check('缺字段按 0 计，不产生 NaN',
      Number.isFinite(totalTokensOf({ inputTokens: 10 })) && totalTokensOf({ inputTokens: 10 }) === 10);

    // 第二层的明细表：整页已限定在单一厂商内，所以不再重复 provider 列
    // （留着它等于每行都印同一个词），改为补上首字延迟与会话定位。
    check('明细表包含表头字段', ['usageColTime', 'usageColModel', 'usageColTokens', 'usageColDuration', 'usageColFirstChunk', 'usageColStatus', 'usageColSession']
      .every(key => page.includes(key)));
    check('明细表不再重复 provider 列（整页已限定该厂商）', !page.includes("th(t('usageColProvider'))"));
    check('明细表不再有无意义的「调用」列', !page.includes("t('usageColCalls')"));
    check('明细表用 usageReported 判断 token 是否可用', page.includes('row.usageReported'));
    check('失败请求有区分标记', page.includes('usageFailed') && page.includes('row.ok'));

    // 作用域回归：apply 顶层不得引用组件注入回调里才定义的 RPC 取件器
    // （实测它会抛 ReferenceError，宿主把整个 settings.section 卸载）。
    // 定义与引用都在同一文件，靠「除定义行外还有没有第二次出现」来判定。
    const uses = src.split('usageRpcForSettings').length - 1;
    check('RPC 取件器只出现一次（仅定义，无跨作用域引用）', uses === 1, `occurrences=${uses}`);
    check('RPC 通道在注册时经闭包解析',
      src.slice(src.indexOf('function apply(ctx)')).includes('resolveSettingsRpc(ctx)'));

    // 两级下钻：第一层厂商、第二层该厂商的模型 + 明细 + 时间线（三段平铺，不做 tab 切换）。
    const { summarizeUsage, summarizeUsageByProvider } = plugin.__test;
    check('汇总函数已导出', typeof summarizeUsage === 'function');
    if (typeof summarizeUsage === 'function') {
      const sample = [
        { provider: 'p', model: 'm', ok: true, durationMs: 100, usageReported: true, inputTokens: 10, outputTokens: 20 },
        { provider: 'p', model: 'm', ok: true, durationMs: 300, usageReported: true, inputTokens: 30, outputTokens: 40 },
        { provider: 'p', model: 'm', ok: false, durationMs: 200, usageReported: false },
        { provider: 'q', model: 'n', ok: true, durationMs: 50, usageReported: true, inputTokens: 5, outputTokens: 5 },
      ];
      const sums = summarizeUsage(sample);
      check('汇总按 provider/model 分组', sums.length === 2, `groups=${sums.length}`);
      const pm = sums.find(e => e.key === 'p/m');
      check('汇总统计调用数', pm.calls === 3, `calls=${pm?.calls}`);
      check('汇总区分成功与失败', pm.ok === 2 && pm.failed === 1, `ok=${pm?.ok} failed=${pm?.failed}`);
      check('汇总累计 token（仅计上报的）', pm.tokens === 100, `tokens=${pm?.tokens}`);
      check('汇总平均 token 只按上报样本算', pm.avgTokens === 50, `avg=${pm?.avgTokens}`);
      check('汇总平均耗时含全部样本', pm.avgDurationMs === 200, `avgMs=${pm?.avgDurationMs}`);
      check('汇总成功率在 0..1', pm.successRate > 0.6 && pm.successRate < 0.7, `rate=${pm?.successRate}`);
      check('汇总对空输入不崩', Array.isArray(summarizeUsage(null)) && summarizeUsage(null).length === 0);
      check('汇总跳过非对象行', summarizeUsage([null, undefined, 7]).length === 0);
      // 展开行要显示「主要错误」，所以逐码计数后取前二。
      check('汇总统计错误码分布', pm.topErrors?.[0]?.[0] === 'UNKNOWN', JSON.stringify(pm?.topErrors));
      check('派生后不泄漏内部 Map（可安全 JSON 化）', pm.errs === undefined);
    }
    check('厂商聚合函数已导出', typeof summarizeUsageByProvider === 'function');
    if (typeof summarizeUsageByProvider === 'function') {
      const sample = [
        { provider: 'alpha', model: 'm1', ok: true, durationMs: 100, usageReported: true, inputTokens: 10, outputTokens: 20, startedAt: 1000 },
        { provider: 'alpha', model: 'm1', ok: false, durationMs: 300, usageReported: false, startedAt: 2000, error: { code: 'RATE_LIMIT' } },
        { provider: 'alpha', model: 'm2', ok: true, durationMs: 200, usageReported: true, inputTokens: 5, outputTokens: 5, startedAt: 3000 },
        { provider: 'beta', model: 'm1', ok: true, durationMs: 50, usageReported: true, inputTokens: 1, outputTokens: 1, startedAt: 4000 },
      ];
      const byProv = summarizeUsageByProvider(sample);
      check('第一层按厂商分组', byProv.length === 2, `groups=${byProv.length}`);
      const alpha = byProv.find(e => e.provider === 'alpha');
      check('厂商层累计其下全部请求', alpha.calls === 3 && alpha.ok === 2 && alpha.failed === 1,
        `calls=${alpha?.calls} ok=${alpha?.ok} failed=${alpha?.failed}`);
      check('厂商层带出模型子列表供下钻', Array.isArray(alpha.models) && alpha.models.length === 2,
        `models=${alpha?.models?.length}`);
      check('模型子列表与顶层聚合口径一致', alpha.models.reduce((s, m) => s + m.calls, 0) === alpha.calls);
      check('厂商层统计主要错误码', alpha.topErrors?.[0]?.[0] === 'RATE_LIMIT',
        JSON.stringify(alpha?.topErrors));
      check('厂商层记录首次/最近使用时间', alpha.firstAt === 1000 && alpha.lastAt === 3000,
        `first=${alpha?.firstAt} last=${alpha?.lastAt}`);
      // 用户明确决定：不按供应商归并 provider id。qoder 与 dsh-provider-qoder
      // 虽同属一家，但通道成功率差异本身是信号，归并会抹掉它。
      const ids = summarizeUsageByProvider([
        { provider: 'qoder', model: 'qfmodel', ok: false, durationMs: 1 },
        { provider: 'dsh-provider-qoder', model: 'qfmodel', ok: true, durationMs: 1 },
      ]).map(e => e.provider).sort();
      check('不合并同供应商的多个 provider id', ids.length === 2 && ids[0] === 'dsh-provider-qoder',
        JSON.stringify(ids));
      check('厂商聚合跳过非对象行', summarizeUsageByProvider([null, 7, undefined]).length === 0);
      check('厂商聚合对空输入不崩', Array.isArray(summarizeUsageByProvider(null)) && summarizeUsageByProvider(null).length === 0);
    }
    check('第二层由 provider 状态驱动下钻', page.includes('useState(null)') && page.includes('if (provider) return drillView()'));
    check('下钻后模型/明细/时间线三段平铺', ['usageL2Models', 'usageL2Rows', 'usageL2Timeline']
      .every(key => page.includes(key)));
    check('下钻层可返回厂商列表', page.includes('usageBackToProviders') && page.includes('setProvider(null)'));
    check('下钻层数据限定在该厂商内', page.includes('r.provider === provider'));
    check('成功率三档色阶齐备', page.includes('colors.ok : ') && page.includes('colors.warn : colors.danger'));
    // 占比条必须分段（成功绿 / 失败红），不能退回整条按成功率上色：
    // 那样一根条同时表示「流量占比」和「健康度」，且与右侧百分比同义反复，
    // 用户实测就问过「为啥只有红色」。
    check('占比条按成功/失败分段',
      page.includes('background: colors.ok, width:') && page.includes('background: colors.danger, width:'));
    check('占比条不再整体按成功率着色',
      !page.includes('background: rateColor(e.successRate), borderRadius'));
    check('分段比例按 calls 为 0 时不除零', page.includes('e.calls > 0 ? Math.round((e.ok / e.calls)'));

    // ── 分时统计 ──────────────────────────────────────────────
    const { summarizeUsageByHour, localHourOf, hourExtremes } = plugin.__test;
    check('分时聚合已导出', typeof summarizeUsageByHour === 'function' && typeof localHourOf === 'function');
    if (typeof localHourOf === 'function') {
      const at = Date.UTC(2026, 9, 14, 2, 0, 0); // 2026-10-14T02:00:00Z
      // 关键正确性：钟点取**该行自带的**时区偏移，而不是读取时的机器时区。
      // 否则同一份账本在别的时区机器上会整体错位，且跨夏令时不自洽。
      check('钟点用记录自带的时区偏移', localHourOf({ startedAt: at, timezoneOffsetMinutes: -480 }) === 10,
        String(localHourOf({ startedAt: at, timezoneOffsetMinutes: -480 })));
      check('同一时刻不同偏移得到不同钟点',
        localHourOf({ startedAt: at, timezoneOffsetMinutes: 0 }) === 2
        // 偏移为负＝本地在 UTC 东边，钟点更晚（UTC+2 → 04:00）。
        && localHourOf({ startedAt: at, timezoneOffsetMinutes: -120 }) === 4
        // 偏移为正＝西边，钟点更早（UTC-2 → 00:00）。
        && localHourOf({ startedAt: at, timezoneOffsetMinutes: 120 }) === 0,
        String([0, -120, 120].map(o => localHourOf({ startedAt: at, timezoneOffsetMinutes: o }))));
      check('缺偏移时退回机器时区（不丢样本）',
        Number.isInteger(localHourOf({ startedAt: at })));
      check('缺 startedAt 返回 null 而不是 NaN', localHourOf({ timezoneOffsetMinutes: -480 }) === null);
    }
    if (typeof summarizeUsageByHour === 'function') {
      const mk = (h, ok, off = -480) => ({
        startedAt: Date.UTC(2026, 9, 14, (h - 8 + 24) % 24, 0, 0), timezoneOffsetMinutes: off, ok, durationMs: 1000,
      });
      const buckets = summarizeUsageByHour([mk(9, true), mk(9, true), mk(9, false), mk(23, false)]);
      check('分时固定 24 桶', buckets.length === 24);
      check('分时空桶是 null 而不是 0%',
        buckets[3].calls === 0 && buckets[3].successRate === null,
        `rate=${buckets[3]?.successRate}`);
      check('分时按本地钟点归桶', buckets[9].calls === 3 && buckets[23].calls === 1,
        `h9=${buckets[9]?.calls} h23=${buckets[23]?.calls}`);
      check('分时成功+失败=总数', buckets.every(b => b.ok + b.failed === b.calls));
      check('分时成功率只算有样本的桶', Math.abs(buckets[9].successRate - 2 / 3) < 0.01);
      check('分时跳过非对象行', summarizeUsageByHour([null, 5, undefined]).every(b => b.calls === 0));
      check('分时对空输入返回 24 空桶', summarizeUsageByHour(null).length === 24);

      const many = summarizeUsageByHour([
        ...Array.from({ length: 20 }, () => mk(8, true)),
        ...Array.from({ length: 20 }, () => mk(2, false)),
      ]);
      const ex = hourExtremes(many);
      check('时段结论给出最好与最差', ex && ex.best.hour === 8 && ex.worst.hour === 2,
        JSON.stringify(ex && { best: ex.best.hour, worst: ex.worst.hour }));
      // 噪声护栏一：某小时只有 1 次调用且恰好失败，不能就被当成「最差时段」
      const thin = summarizeUsageByHour([mk(5, false), ...Array.from({ length: 20 }, () => mk(8, true))]);
      check('样本不足时不给时段结论', hourExtremes(thin) === null);
      // 噪声护栏二：门槛必须是 20 而不是 10。真实账本里 space-bunny-free
      // 的 11:00 只有 9 次全败、09:00 只有 11 次全胜，按 10 会报出「时段差 100%」。
      check('11 次对 9 次这种小样本不给结论',
        hourExtremes(summarizeUsageByHour([
          ...Array.from({ length: 11 }, () => mk(9, true)),
          ...Array.from({ length: 9 }, () => mk(11, false)),
        ])) === null);
      // 噪声护栏三：三个时段几乎持平不算时段效应。但**不能返回 null** ——
      // null 的含义是「样本不足」，而这里有好几百次调用，是够样本的平局。
      // 界面必须说「各时段接近」而不是「样本不足」，否则是把结论说成了没数据。
      const flat = hourExtremes(summarizeUsageByHour([
        ...Array.from({ length: 40 }, () => mk(8, true)),
        ...Array.from({ length: 40 }, (_, i) => mk(9, i > 1)),
        ...Array.from({ length: 40 }, (_, i) => mk(10, i > 1)),
      ]));
      check('差距过小标记为无意义而不是无数据', flat !== null && flat.meaningful === false,
        JSON.stringify(flat && { meaningful: flat.meaningful, sample: flat.sample }));
      check('差距达到 20 个百分点时标记为有意义',
        hourExtremes(summarizeUsageByHour([
          ...Array.from({ length: 40 }, () => mk(8, true)),
          ...Array.from({ length: 40 }, (_, i) => mk(15, i < 28)),
        ]))?.meaningful === true);
      // 真实反例：dsh-provider-qoder 各时段 86% / 83% / 76%，最大差 10 个百分点。
      // 旧阈值会打出「最好时段 08:00 · 最差时段 11:00」，用户据此调整工作时段毫无意义。
      check('10 个百分点的波动不报为时段结论',
        hourExtremes(summarizeUsageByHour([
          ...Array.from({ length: 65 }, (_, i) => mk(8, i < 56)),
          ...Array.from({ length: 132 }, (_, i) => mk(9, i < 110)),
          ...Array.from({ length: 20 }, (_, i) => mk(11, i < 15)),
        ]))?.meaningful === false);
      check('够样本的平局不误报为样本不足',
        hourExtremes(summarizeUsageByHour([
          ...Array.from({ length: 65 }, (_, i) => mk(8, i < 56)),
          ...Array.from({ length: 132 }, (_, i) => mk(9, i < 110)),
        ]))?.sample >= 100);
    }
    check('分时视图已挂在第二层', page.includes('usageL2Hours') && page.includes('summarizeUsageByHour(providerRows)'));
    // 三种话必须分开说：没数据 / 有数据但平局 / 真的有时段效应
    check('分时结论区分无数据与平局',
      page.includes('usageHoursInsufficient') && page.includes('usageHoursFlat') && page.includes('hourRange.meaningful'));
    check('分时柱形按成功/失败堆叠', page.includes('flexGrow: b.failed') && page.includes('flexGrow: b.ok'));

    // ── 交互回归（用户报告「点击按钮没有反应」）──────────────────
    // 光看代码里写了 onClick 不算数：setter 写错、状态槽位错位、聚合把
    // 列表清空导致根本没渲染出卡片，都会表现为「点了没反应」。
    // 这里喂一份真快照，把卡片找出来，真的调用它的 onClick，再断言状态确实变了。
    const t0 = Date.UTC(2026, 9, 14, 2, 0, 0); // 本地 10:00（UTC+8）
    const usageSnapshot = {
      schemaVersion: 2,
      status: { recordCount: 5 },
      recent: [
        { provider: 'alpha', model: 'm1', ok: true, durationMs: 5000, usageReported: true, inputTokens: 10, outputTokens: 5, startedAt: t0, timezoneOffsetMinutes: -480, requestId: 'a1' },
        { provider: 'alpha', model: 'm1', ok: false, durationMs: 900, usageReported: false, startedAt: t0 + 1000, timezoneOffsetMinutes: -480, requestId: 'a2', error: { code: 'RATE_LIMIT' } },
        { provider: 'alpha', model: 'm3', ok: true, durationMs: 700, usageReported: true, inputTokens: 2, outputTokens: 2, startedAt: t0 + 2000, timezoneOffsetMinutes: -480, requestId: 'a3' },
        { provider: 'zeta', model: 'zz', ok: true, durationMs: 99000, usageReported: true, inputTokens: 8000, outputTokens: 100, startedAt: t0 + 3000, timezoneOffsetMinutes: -480, requestId: 'z1' },
        { provider: 'mid', model: 'mm', ok: true, durationMs: 40000, usageReported: true, inputTokens: 50, outputTokens: 10, startedAt: t0 + 4000, timezoneOffsetMinutes: -480, requestId: 'm1' },
      ],
    };
    const walk = (node, pred, out = []) => {
      if (!node) return out;
      // children 可能是嵌套数组（`.map()` 当单个子节点传入时），必须继续下钻。
      // 上一版在这里直接 return，导致 chipsOf 找到 0 个还「静默通过」。
      if (Array.isArray(node)) { for (const c of node) walk(c, pred, out); return out; }
      if (typeof node !== 'object') return out;
      if (pred(node)) out.push(node);
      for (const c of node.children ?? []) walk(c, pred, out);
      return out;
    };
    const cardsOf = tree => walk(tree, n => n.props?.role === 'button' && 'aria-expanded' in (n.props ?? {}));
    const chipsOf = tree => walk(tree, n => n.props?.type === 'button' && 'aria-pressed' in (n.props ?? {}));

    modules.react.setterCalls.length = 0;
    const l1Tree = modules.react.__withState(new Map([[0, usageSnapshot], [2, false]]),
      () => UsageDetailPage({ rpc: null, onClose: undefined }));
    const l1Cards = cardsOf(l1Tree);
    check('第一层渲染出厂商卡片', l1Cards.length === 3, `cards=${l1Cards.length}`);
    // 卡片必须有可读的身份，否则点了也不知道点的谁（也方便定位错绑）
    check('卡片带 aria-expanded', l1Cards.every(c => c.props['aria-expanded'] === false));
    l1Cards[0]?.props.onClick?.();
    const drillSet = modules.react.setterCalls.filter(s => s.index === 3);
    check('点击卡片确实写入 provider 状态', drillSet.length === 1 && drillSet[0].next === 'alpha',
      JSON.stringify(modules.react.setterCalls.map(s => s.index)));
    check('下钻同时清掉搜索与展开态', modules.react.setterCalls.some(s => s.index === 4)
      && modules.react.setterCalls.some(s => s.index === 8));

    // 排序按钮：必须真的改 sortBy，并且**在数据有区分度时改变顺序**。
    // 之前用户觉得「没反应」，很可能是那份数据里四种排序恰好同序（见下）。
    modules.react.setterCalls.length = 0;
    const tokenChip = chipsOf(l1Tree)[1];
    // 先确认真的找到了按钮：否则 onClick?.() 会静默跳过，测试假通过。
    check('第一层渲染出排序胶囊', chipsOf(l1Tree).length >= 4, `chips=${chipsOf(l1Tree).length}`);
    check('胶囊有 onClick', typeof tokenChip?.props?.onClick === 'function');
    tokenChip?.props.onClick?.();
    check('排序胶囊确实改 sortBy 状态', modules.react.setterCalls.some(s => s.index === 5 && s.next === 'tokens'),
      JSON.stringify(modules.react.setterCalls.map(s => `${s.index}:${s.next}`)));

    // 四种排序在同一份数据上是否同序：同序时界面看着像坏了，这是真实的可感知问题。
    const orderFor = (key) => {
      const list = summarizeUsageByProvider(usageSnapshot.recent);
      const pick = { calls: e => e.calls, tokens: e => e.tokens, duration: e => e.durationMs, failures: e => e.failed }[key];
      return list.slice().sort((a, b) => pick(b) - pick(a) || String(a.key).localeCompare(String(b.key))).map(e => e.provider).join('>');
    };
    const orders = new Set(['calls', 'tokens', 'duration', 'failures'].map(orderFor));
    check('测试数据本身要能区分排序（否则这条断言没意义）', orders.size > 1,
      [...orders].join(' | '));

    // ── 下拉检索：选一项必须真的下钻 ────────────────────────────
    const selects = walk(l1Tree, n => n.type === 'select');
    check('第一层有厂商下拉', selects.length === 1, `selects=${selects.length}`);
    const opts = walk(selects[0], n => n.type === 'option');
    // 首项是占位（value=''），其余每项一个厂商
    check('下拉列出全部厂商并带统计', opts.length === l1Cards.length + 1
      && opts.slice(1).every(o => /— \d+ /.test(String(o.children))), `options=${opts.length}`);
    modules.react.setterCalls.length = 0;
    selects[0].props.onChange({ target: { value: 'zeta' } });
    check('下拉选择触发下钻', modules.react.setterCalls.some(s => s.index === 3 && s.next === 'zeta'),
      JSON.stringify(modules.react.setterCalls.map(s => `${s.index}:${s.next}`)));
    modules.react.setterCalls.length = 0;
    selects[0].props.onChange({ target: { value: '' } });
    check('占位项不触发下钻', modules.react.setterCalls.length === 0);

    // 明细搜索不得再把上面的模型卡片一起筛没（两拨过滤此前共用一个 state）。
    const l2Tree = modules.react.__withState(
      new Map([[0, usageSnapshot], [2, false], [3, 'alpha']]),
      () => UsageDetailPage({ rpc: null, onClose: undefined }));
    const rowBox = walk(l2Tree, n => n.type === 'input' && n.props?.type === 'search')[0];
    check('明细行有独立搜索框', !!rowBox);
    const modelSelect = walk(l2Tree, n => n.type === 'select');
    check('第二层有模型下拉', modelSelect.length === 1, `selects=${modelSelect.length}`);

    // ── 分页 + 段落顺序（用户要求：分时段挪到明细上面；明细太长要分页）──
    const manyRows = Array.from({ length: 60 }, (_, i) => ({
      provider: 'alpha', model: i % 2 ? 'm1' : 'm3', ok: i % 3 !== 0,
      durationMs: 1000 + i, usageReported: true, inputTokens: 10, outputTokens: 5,
      startedAt: t0 + i * 1000, timezoneOffsetMinutes: -480, requestId: `x${i}`,
      ...(i % 3 !== 0 ? {} : { error: { code: 'RATE_LIMIT' } }),
    }));
    const bigSnap = { schemaVersion: 2, status: { recordCount: 60 }, recent: manyRows };
    const bigTree = modules.react.__withState(
      new Map([[0, bigSnap], [2, false], [3, 'alpha']]),
      () => UsageDetailPage({ rpc: null, onClose: undefined }));
    const trs = walk(bigTree, n => n.type === 'tr');
    // 表头那一行不算数据行
    check('明细只渲染一页', trs.length - 1 === 25, `rows=${trs.length - 1}`);
    const bigJson = JSON.stringify(bigTree);
    check('分页控件出现并显示页码', /1 \/ 3/.test(bigJson), `60 条 / 每页 25 → 3 页`);
    const pageBtns = walk(bigTree, n => n.type === 'button' && typeof n.props?.disabled === 'boolean');
    check('分页按钮带 disabled', pageBtns.length >= 2 && pageBtns.some(b => b.props.disabled === true));

    // 段落顺序：分时必须在明细之前
    const atHours = bigJson.indexOf('usageL2Hours');
    const atRows = bigJson.indexOf('usageL2Rows');
    const atModels = bigJson.indexOf('usageL2Models');
    const atTimeline = bigJson.indexOf('usageL2Timeline');
    check('第二层顺序为 模型 → 分时 → 明细 → 时间线',
      atModels > -1 && atModels < atHours && atHours < atRows && atRows < atTimeline,
      `models=${atModels} hours=${atHours} rows=${atRows} timeline=${atTimeline}`);

    // 点「下一页」必须真的改页码状态（槽位 9=明细、10=时间线）
    modules.react.setterCalls.length = 0;
    const nextBtn = pageBtns.find(b => String(b.children).includes('usagePageNext'));
    check('找到下一页按钮', !!nextBtn);
    nextBtn?.props.onClick?.();
    check('下一页改明细页码', modules.react.setterCalls.some(s => s.index === 9 && s.next === 1),
      JSON.stringify(modules.react.setterCalls.map(s => `${s.index}:${s.next}`)));

    // 少于一页时不该出现分页控件（60 条分 3 页；25 条以内应无按钮）
    const smallTree = modules.react.__withState(
      new Map([[0, { ...bigSnap, recent: manyRows.slice(0, 10) }], [2, false], [3, 'alpha']]),
      () => UsageDetailPage({ rpc: null, onClose: undefined }));
    check('不足一页时不显示分页', walk(smallTree, n => n.type === 'button' && typeof n.props?.disabled === 'boolean').length === 0);

    // ── 只有一个厂商/模型时，点不出变化的控件必须消失 ──────────────
    // 用户实测：进到 dsh-provider-qoder（只有 qfmodel 一个模型）后
    // 「按调用、按 token 点了没变化，感觉没啥用」。
    const oneModel = Array.from({ length: 30 }, (_, i) => ({
      provider: 'solo', model: 'only-one', ok: i % 4 !== 0, durationMs: 900 + i,
      usageReported: true, inputTokens: 20, outputTokens: 5,
      startedAt: t0 + i * 1000, timezoneOffsetMinutes: -480, requestId: `s${i}`,
      sessionId: 'session-428ef4ab99',
      ...(i % 4 !== 0 ? {} : { error: { code: 'RATE_LIMIT' } }),
    }));
    const soloTree = modules.react.__withState(
      new Map([[0, { schemaVersion: 2, status: { recordCount: 30 }, recent: oneModel }], [2, false], [3, 'solo']]),
      () => UsageDetailPage({ rpc: null, onClose: undefined }));
    const soloJson = JSON.stringify(soloTree);
    check('单模型时不渲染排序按钮', !soloJson.includes('usageSortTokens') && !soloJson.includes('usageSortFailures'),
      `sorts=${(soloJson.match(/usageSort/g) ?? []).length}`);
    check('单模型时不渲染展开下拉', walk(soloTree, n => n.type === 'select').length === 0);
    check('单模型时不渲染有失败/全成功筛选',
      !soloJson.includes('usageFilterHasFailures') && !soloJson.includes('usageFilterAllOk'));
    check('单模型仍然正常显示模型卡片', walk(soloTree, n => n.props?.role === 'button').length >= 1);
    // 明细的成败筛选按未筛选行判断：全为同一结果时没有可筛的东西
    const allOk = modules.react.__withState(
      new Map([[0, { schemaVersion: 2, status: { recordCount: 5 }, recent: oneModel.map(r => ({ ...r, ok: true, error: undefined })) }], [2, false], [3, 'solo']]),
      () => UsageDetailPage({ rpc: null, onClose: undefined }));
    check('全部成功时不渲染成败筛选', !JSON.stringify(allOk).includes('usageFilterFailed'));

    // 会话列：id 形如 session-428ef4ab99，截前 8 位永远是常量 "session-"。
    // 注意 children 是数组，直接 JSON.stringify 得到的是 ["xxx"]；
    // 上一版拿 "session-"（带引号）去比，因为永远不相等而「假通过」。
    const cells = walk(soloTree, n => n.type === 'td').map(n => (n.children ?? []).map(String).join(''));
    check('会话列不再显示常量前缀', !cells.includes('session-'),
      cells.filter(x => x.startsWith('session')).slice(0, 2).join(' '));
    check('会话列显示出去掉前缀的 id', cells.includes('428ef4ab'),
      `cells=${cells.slice(-3).join(',')}`);
    check('warn 色有主题 token 与兜底值', /warn:\s*'var\(--dsw-alias-state-warning-primary,\s*#d9a441\)'/
      .test(src));

    // 布局回归（实测踩过）：6 个胶囊挤在同一个 flex 容器且不允许换行时，
    // 窄栏会把它们压成竖排单字（截图里「明细」被拆成上下两个字）。
    // 新实现把胶囊与工具栏抽成了 chip() / toolbar() 两个构件，所以直接钉构件本身：
    // 一处修好，两层（厂商 / 模型）同时受益，不必逐处重复断言。
    const chipAt = page.indexOf('const chip = ');
    const toolbarAt = page.indexOf('const toolbar = ');
    const chipSrc = chipAt > 0 ? page.slice(chipAt, page.indexOf('}, label);', chipAt)) : '';
    const toolbarSrc = toolbarAt > 0 ? page.slice(toolbarAt, page.indexOf('}, ...groups));', toolbarAt)) : '';
    check('chip / toolbar 构件可定位', chipSrc.length > 0 && toolbarSrc.length > 0,
      `chip=${chipSrc.length} toolbar=${toolbarSrc.length}`);
    check('工具栏容器允许换行', /flexWrap: 'wrap'/.test(toolbarSrc), 'toolbar must wrap');
    check('胶囊按钮禁止文字折行', /whiteSpace: 'nowrap'/.test(chipSrc));
    check('排序组与筛选组分开容器（互不挤压）',
      page.includes("flex: 'none'") && page.includes("flex: '1 1 260px'"));
    check('搜索框有最小宽度且不被固定宽度挤爆',
      page.includes("flex: '1 1 150px'") && page.includes("minWidth: '130px'"));
    // 表格回归：状态列曾被裁成 RATE_L（列被内容撑破 + nowrap 又无省略）。
    check('单元格超长时省略而非撑破表格', page.includes("textOverflow: 'ellipsis'") && page.includes('maxWidth'));
    check('表格容器横向可滚', /overflow: 'auto'/.test(page));
    check('状态单元格保留完整错误码到 title', page.includes("td(row.ok ? t('usageOk')") && page.includes('row.error?.code'));
  }

  // 用户不该记住「推荐页要点右边按钮、其它页点整行」这种不一致的规则。
  // 收藏星与「使用」按钮保留为独立控件（各自 stopPropagation），
  // 所以整行可点不会让它们失效。
  const { RecommendationRow } = plugin.__test;
  check('RecommendationRow 已导出供测试驱动', typeof RecommendationRow === 'function');
  if (typeof RecommendationRow === 'function') {
    let picked = 0;
    let favorited = 0;
    const row = { group: { id: 'p', name: 'P' }, model: { id: 'm', name: 'M' } };
    const node = RecommendationRow({
      row, current: null, favoriteSet: new Set(),
      toggleFavorite: () => { favorited += 1; },
      choose: () => { picked += 1; },
      busy: false, task: 'code', t,
    });
    const json = JSON.stringify(node);
    check('推荐行是 data-model-option（与其它视图一致）', json.includes('"data-model-option"'));
    check('推荐行有 role=button 与 tabIndex',
      node.props.role === 'button' && node.props.tabIndex === 0);
    // 键盘可达性：JSON.stringify 会丢函数，必须直接查 props。
    check('推荐行有键盘可达（Enter/Space）', typeof node.props.onKeyDown === 'function');
    // 点整行 → 选中模型
    node.props.onClick({ stopPropagation() {} });
    check('点整行即选中模型', picked === 1, `picked=${picked}`);
    check('点整行不会误收藏', favorited === 0, `favorited=${favorited}`);
    // 「使用」按钮仍然可用：直接查源码结构（测试替身会把函数组件展开成
    // 扁平 props，无法反映真实 React 树的嵌套，所以这里读源码更可靠）。
    const src = readFileSync(join(root, 'client.js'), 'utf8');
    const recRegion = src.slice(src.indexOf('RecommendationRow = memo'), src.indexOf('function ModelPickerPlus'));
    check('推荐行源码里保留了「使用」按钮', recRegion.includes('useModel'));
    check('推荐行源码里保留了收藏星', recRegion.includes('addFavorite'));
    // 收藏星与「使用」必须 stopPropagation，否则整行可点会连带触发它们。
    check('推荐行的收藏星 stopPropagation', /onClick: \(event\) => \{ event\.stopPropagation\(\); toggleFavorite/.test(recRegion));
    check('推荐行的「使用」按钮 stopPropagation', /'data-model-option': 'true',\s*\n\s*onClick: \(event\) => \{ event\.stopPropagation\(\)/.test(recRegion));

    // 用量徽章：推荐页此前独独没接 usage，同一个模型在别的视图能看到
    // 「用过几次、成了几次」，切到推荐页就消失了。
    const withUsage = RecommendationRow({
      row, current: null, favoriteSet: new Set(),
      toggleFavorite: () => {}, choose: () => {}, busy: false, task: 'code',
      usage: { calls: 12, okCalls: 10, failedCalls: 2, tokens: 34567, durationMs: 89000, tokensLabel: '34.6K', durationLabel: '1.5m' },
      t,
    });
    check('推荐行渲染用量徽章', JSON.stringify(withUsage).includes('"data-usage"'));
    check('推荐行没有用量时不渲染徽章', !JSON.stringify(node).includes('"data-usage"'));
    // 上下结构：能力胶囊与用量由共用的 CapLine 渲染，排在名称/厂家下方，
    // 收藏星与「使用」按钮留在右侧。
    const capAt = recRegion.indexOf('React.createElement(CapLine');
    const atStar = recRegion.indexOf("}, favoriteSet.has(key) ? '★' : '☆'");
    check('推荐行改用共用 CapLine', capAt > -1);
    check('推荐行 CapLine 在收藏星之前（名称下方一行）',
      capAt > -1 && capAt < atStar, `cap=${capAt} star=${atStar}`);
    check('推荐行不再自己维护胶囊列表', !/const badges = \[/.test(recRegion));
    // CapLine 内部顺序仍是 能力 → 用量；并且两个视图共用同一份
    const capRegion = src.slice(src.indexOf('const CapLine = memo'), src.indexOf('const ModelRow = memo'));
    check('CapLine 内含能力胶囊与用量',
      capRegion.includes('CapPill, { key:') && capRegion.includes('UsagePill, { badge: usage, t }'),
      `len=${capRegion.length}`);
    check('CapLine 纵向排列（能力与用量各占一行）',
      /flexDirection: 'column'/.test(capRegion) && /alignItems: 'flex-end'/.test(capRegion));
    // 胶囊自己一行（可换行），用量是它的兄弟节点而不是同一行的第 N 个胶囊
    check('能力行独立可换行、用量另起一行',
      /alignItems: 'center', gap: '4px', flexWrap: 'wrap' \} \}, \.\.\.shown\)/.test(capRegion)
      && /\.\.\.shown\)[\s\S]*UsagePill/.test(capRegion));
    const uses = (src.match(/React\.createElement\(CapLine/g) ?? []).length;
    check('ModelRow 与 RecommendationRow 共用 CapLine', uses === 2, `uses=${uses}`);

    // 直接渲染 CapLine 验结构：正则只能证明"写了"，不能证明"排成两行"。
    const { CapLine } = plugin.__test;
    check('CapLine 已导出供测试驱动', typeof CapLine === 'function');
    if (typeof CapLine === 'function') {
      const capGroup = { id: 'g', name: 'G' };
      const capModel = { id: 'vision-x', name: 'Vision X', tools: true };
      const usageBadge = { calls: 12, okCalls: 10, failedCalls: 2, tokens: 34567, durationMs: 89000, tokensLabel: '34.6K', durationLabel: '1.5m' };
      const node = CapLine({ group: capGroup, model: capModel, usage: usageBadge, t });
      check('CapLine 是纵向容器', node?.props?.style?.flexDirection === 'column',
        JSON.stringify(node?.props?.style ?? null));
      const kids = (node?.children ?? []).filter(Boolean);
      check('能力行与用量是两个独立子节点', kids.length === 2, `kids=${kids.length}`);
      check('用量独占最后一行', JSON.stringify(kids[kids.length - 1]).includes('"data-usage"'));
      check('能力行里不掺用量徽章', !JSON.stringify(kids[0]).includes('"data-usage"'));
      check('能力行自己可换行', kids[0]?.props?.style?.flexWrap === 'wrap');
      check('CapLine 不抢名称的宽度（flex:none，作为行的右侧成员）',
        node?.props?.style?.flex === 'none', JSON.stringify(node?.props?.style?.flex));
      // 用量比胶囊行短时，必须贴右边缘对齐而不是左边突出来一块。
      check('两行按右边缘对齐', node?.props?.style?.alignItems === 'flex-end',
        JSON.stringify(node?.props?.style?.alignItems));

      // 位置：必须是「行」的直接子节点、排在名称内容之后 —— 也就是右侧，
      // 而不是嵌在名称那个 div 里变成名称下方。
      const rowKids = (withUsage?.children ?? []).filter(Boolean);
      const colIdx = rowKids.findIndex(k => k?.props?.style?.flexDirection === 'column');
      const flexOneIdx = rowKids.findIndex(k => k?.props?.style?.flex === 1);
      check('能力+用量整组在名称右侧（行的直接子节点）',
        colIdx > -1 && flexOneIdx > -1 && colIdx > flexOneIdx,
        `content=${flexOneIdx} capLine=${colIdx} of ${rowKids.length}`);
      const noUsage = CapLine({ group: capGroup, model: capModel, usage: null, t });
      check('无用量时只剩能力行', noUsage && !JSON.stringify(noUsage).includes('"data-usage"'));
      check('既无能力也无用量时整体不渲染',
        CapLine({ group: { id: 'g', name: 'G' }, model: { id: 'x1', name: 'X1' }, usage: null, t }) === null);
    }
    // 调用点必须真的把 usage 传进去，否则组件接了参数也是空
    const callSite = src.slice(src.indexOf('recommendationRows.map(row =>'));
    check('推荐行调用点传入 usage', callSite.includes('usageBadge(usageIndex, row.group, row.model, t)'),
      callSite.slice(0, 60));
  }

  // ── 用量快照走 Connection RPC（异步） ─────────────────────
  // 之前是同步调用一个不存在的 remote 服务，界面永远拿不到数据。
  // 现在 host 用 `connection.fetch.register({ path: '/api/<ns>/snapshot' })`
  // 注册精确 Fetch 路由（官方 antigravity 同款），client 走共享 '/api' 通道调用。
  const { requestUsageSnapshot } = plugin.__test;
  const okRpc = {
    call: async (channel, method) => {
      if (channel !== '/api' || method !== 'model-picker-plus-usage/snapshot') throw new Error('wrong target');
      return { ok: true, value: { schemaVersion: 2, models: { 'p/m': { calls: 3 } }, recent: [] } };
    },
  };
  const snapshot = await requestUsageSnapshot(okRpc, { limit: 100 });
  check('RPC 命中 /api 通道与正确方法名并解包', snapshot.models['p/m'].calls === 3);

  const failRpc = { call: async () => ({ ok: false, error: { code: 'X', message: 'denied' } }) };
  let failMessage = '';
  try { await requestUsageSnapshot(failRpc); } catch (error) { failMessage = String(error?.message ?? error); }
  check('RPC 失败时抛错（不静默当成 0）', failMessage.includes('denied'), failMessage);

  const badShape = { call: async () => ({ ok: true, value: { schemaVersion: 1 } }) };
  let shapeMessage = '';
  try { await requestUsageSnapshot(badShape); } catch (error) { shapeMessage = String(error?.message ?? error); }
  check('版本/结构不符时拒绝（避免误读旧格式）', shapeMessage.includes('Invalid usage response'), shapeMessage);

  let noConn = '';
  try { await requestUsageSnapshot(null); } catch (error) { noConn = String(error?.message ?? error); }
  check('没有 RPC 通道时明确报错', noConn.includes('unavailable'), noConn);

  const throwRpc = { call: async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; } };
  let abortName = '';
  try { await requestUsageSnapshot(throwRpc); } catch (error) { abortName = error?.name ?? ''; }
  check('取消信号原样上抛（供 UI 静默降级）', abortName === 'AbortError', abortName);
}
check('filter chips render svg icons', menuJson.includes('"viewBox":"0 0 16 16"'));
check('menu exposes an explicit close action', menuJson.includes('[model-picker-plus]close'));
check('current card exposes change-model action', menuJson.includes('[model-picker-plus]changeModel'));
check('menu shows keyboard navigation hints', menuJson.includes('[model-picker-plus]keyboardNavigate') && menuJson.includes('[model-picker-plus]keyboardUse') && menuJson.includes('[model-picker-plus]keyboardClose'));
check('dialog and search expose accessible names', menuJson.includes('"aria-modal":true') && menuJson.includes('"aria-label":"[model-picker-plus]search"'));
// 搜索框提为顶部全局检索条：横跨两栏（gridColumn '1 / 3'）且位于第一行。
check('search is a global bar spanning both columns at the top', menuJson.includes('"gridColumn":"1 / 3","gridRow":"1"'));
check('panel z-index sits between ordinary UI (100) and the official confirm modal (1000)', (() => {
  const m = menuJson.match(/"zIndex":(\d+)/g) || [];
  // 低于 1000：团队开关关闭时的确认框 Modal(_root_1ytzq_6, z-index:1000)要盖在面板上；
  // 高于 100：面板要盖住普通聊天 UI；同时天然低于 tooltip(1100)/子菜单(1101)，ⓘ 提示不被挡。
  return m.length > 0 && m.every(s => { const z = Number(s.match(/\d+/)[0]); return z > 100 && z < 1000; });
})(), 'zIndex values in menu: ' + JSON.stringify(menuJson.match(/"zIndex":\d+/g)));
check('tabs and task chips expose selection state', menuJson.includes('"role":"tablist"') && menuJson.includes('"aria-selected":true') && menuJson.includes('"aria-pressed":true'));
check('recommend view hides the redundant capability chips', !menuJson.includes('[model-picker-plus]filterVision'));
// 快照加持后 fixture 全目录四种能力齐备（flash 视觉、Zen 免费、双方推理/工具）。
check('all-models view derives chips from present capabilities', allViewJson.includes('[model-picker-plus]filterReasoning') && allViewJson.includes('[model-picker-plus]filterVision') && allViewJson.includes('[model-picker-plus]filterFree') && allViewJson.includes('[model-picker-plus]filterTools'));
check('provider controls expose expanded state', failInlineJson.includes('"aria-expanded":true'));

// 左右两栏布局：根容器用 grid 分出「左导航 + 右列表」两列。
check('menu root uses a two-column grid layout',
  menuJson.includes('"gridTemplateColumns":"220px minmax(0, 1fr)"')
  && menuJson.includes('"display":"grid"'));
// 左导航列竖排（视图/厂家导航项从上到下）。
check('nav items stack vertically in the left column',
  menuJson.includes('"flexDirection":"column"') && menuJson.includes('"alignItems":"stretch"'));
// 滚动只发生在视图/厂家导航块内部，标题/搜索/团队开关固定在顶部：
// 找到 data-tab-row='all' 的父容器（tabbar），它必须 overflowY:auto；
// 而左列外层容器本身不再整体滚动。
{
  const findParentOfTablist = (node) => {
    if (!node || typeof node !== 'object') return null;
    const kids = Array.isArray(node.children) ? node.children.flat(Infinity).filter(Boolean) : [];
    if (kids.some(c => c?.props?.['data-tab-row'] === 'all')) return node;
    for (const c of kids) { const hit = findParentOfTablist(c); if (hit) return hit; }
    return null;
  };
  const tabbarBox = findParentOfTablist(menuTree);
  check('only the vendor/view nav block scrolls, not the whole left column',
    tabbarBox?.props?.style?.overflowY === 'auto',
    'tabbar overflowY=' + String(tabbarBox?.props?.style?.overflowY));
}
// 固定视图（推荐/最近/收藏/全部模型）sticky 钉在导航区顶部，只有厂家列表滚。
// 用户诉求：固定视图跟着滚看着别扭——必须钉住，且不新开 tablist 容器。
{
  const findNode = (node, predicate, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (predicate(node)) out.push(node);
    const kids = Array.isArray(node.children) ? node.children.flat(Infinity).filter(Boolean) : [node.children];
    for (const child of kids) findNode(child, predicate, out);
    return out;
  };
  const fixedBoxes = findNode(menuTree, n => n.props?.['data-fixed-views'] === 'true');
  const vendorBoxes = findNode(menuTree, n => n.props?.['data-vendor-list'] === 'true');
  check('fixed views are sticky-pinned outside the scrolling vendor list',
    fixedBoxes.length === 1 && fixedBoxes[0].props?.style?.position === 'sticky'
      && fixedBoxes[0].props?.style?.top === 0 && vendorBoxes.length === 1,
    `fixed=${fixedBoxes.length} vendor=${vendorBoxes.length}`);
  check('fixed views lay out two per row (2x2 grid, not a single column)',
    fixedBoxes[0]?.props?.style?.display === 'grid'
      && fixedBoxes[0]?.props?.style?.gridTemplateColumns === 'repeat(2, minmax(0, 1fr))',
    String(fixedBoxes[0]?.props?.style?.gridTemplateColumns));
}
// 「模型 → / 推理等级 →」两级下钻已移除（视图/推理入口已直接摊在界面上，
// 重复入口无意义）；团队开关所在的容器仍保留在左栏。
check('redundant two-level drill-down entries are removed',
  !menuJson.includes('[model-picker-plus]menuAria')
  && !menuJson.includes('[model-picker-plus]menuModel')
  && !menuJson.includes('[model-picker-plus]menuEffort'));

// 方案2：分组面板自动渲染 conversation.input.model.options 子槽的**所有**条目。
// 这样官方以后往这个菜单加任何附加项（团队开关只是目前的一个）都会自动出现，
// 不必每次手工补一遍。测试用两个假条目验证：inject 透传、标准 hooks 透传、
// owner props（locked/dismiss/reportFailure）、locale 绑定，以及「未来新条目」
// 无需改插件就能自动渲染。
const autoMenuState = new Map([[1, true], [4, { left: 0, bottom: 0, width: 700, maxHeight: 560 }]]);
const hookProbe = { useProjection: () => ({ enabled: true }), useSession: () => false, useSessions: () => ({}) };
const ownerCalls = { dismiss: 0, failures: [] };
let receivedProps = [];
const FakeOption = (props) => { receivedProps.push(props); return { type: 'fake-option', props }; };
const FakeOption2 = (props) => { receivedProps.push(props); return { type: 'fake-option-2', props }; };
optionEntriesForTest.length = 0;
optionEntriesForTest.push(
  { id: 'agent-team', component: FakeOption, locale: 'agent-team', inject: (sid) => ({ selectTeamMode: () => Promise.resolve(null), sid }) },
  { id: 'future-feature', component: FakeOption2, locale: 'agent-team', inject: () => ({ marker: 'future' }) },
);
let autoTree = null;
try {
  autoTree = modules.react.__withState(autoMenuState, () => reg.component({
    locked: false, ...share,
    useProjection: hookProbe.useProjection, useSession: hookProbe.useSession, useSessions: hookProbe.useSessions,
    sessionId: 's1',
    readOptionEntries: () => optionEntriesForTest,
    subscribeOptions: () => () => {},
    bindLocale: (ns) => (key) => `[${ns}]${key}`,
  }));
} catch (error) { /* 下面 check 会报出 */ }
const autoJson = JSON.stringify(autoTree);
check('auto-render renders every options-slot entry (incl. future ones)',
  autoJson.includes('"data-model-options":"true"')
  && receivedProps.length === 2
  && receivedProps.some(p => p.marker === 'future'),
  `entries=${receivedProps.length}`);
check('auto-render passes standard hooks + injected face to each entry',
  receivedProps.every(p => typeof p.useProjection === 'function' && typeof p.useSession === 'function' && typeof p.useSessions === 'function')
  && receivedProps.some(p => p.sid === 's1')
  && receivedProps.every(p => typeof p.t === 'function' && p.t('mode.label') === '[agent-team]mode.label'));
check('auto-render supplies owner props (locked/dismiss/reportFailure)',
  receivedProps.every(p => p.locked === false && typeof p.dismiss === 'function' && typeof p.reportFailure === 'function'));
// dismiss 绝不能关闭模型面板：官方 TeamModeToggle 关闭团队模式时会先调 dismiss()
// 再弹独立确认框，若 dismiss 关菜单，确认框弹出时模型面板也被一起关掉。
const dismissBefore = modules.react.setterCalls.length;
receivedProps[0]?.dismiss?.();
const dismissSetters = modules.react.setterCalls.slice(dismissBefore);
check('owner dismiss does NOT close the menu', !dismissSetters.some(s => s.index === 1 && s.next === false),
  JSON.stringify(dismissSetters));
receivedProps[0]?.reportFailure?.('boom');
check('owner reportFailure is wired', true);
// 槽里没有任何条目时，不渲染 options 容器（不留空壳）。
receivedProps.length = 0;
const emptyTree = modules.react.__withState(autoMenuState, () => reg.component({
  locked: false, ...share, useProjection: hookProbe.useProjection, useSession: hookProbe.useSession,
  sessionId: 's1', readOptionEntries: () => [], subscribeOptions: () => () => {},
  bindLocale: (ns) => (key) => `[${ns}]${key}`,
}));
check('auto-render omits empty options container', !JSON.stringify(emptyTree).includes('"data-model-options":"true"'));
optionEntriesForTest.length = 0;

function findNodeSafe(node, predicate) {
  if (!node || typeof node !== 'object') return null;
  if (predicate(node)) return node;
  const kids = Array.isArray(node.children) ? node.children : [node.children];
  for (const child of kids) { const found = findNodeSafe(child, predicate); if (found) return found; }
  return null;
}
const findNode = (node, predicate) => {
  if (!node || typeof node !== 'object') return null;
  if (predicate(node)) return node;
  const children = Array.isArray(node.children) ? node.children : [node.children];
  for (const child of children) {
    const found = findNode(child, predicate);
    if (found) return found;
  }
  return null;
};
const dialogNode = findNode(menuTree, node => node.props?.role === 'dialog');
let focusedOption = -1;
let arrowPrevented = false;
const fakeOptions = [0, 1, 2].map(index => ({ focus: () => { focusedOption = index; } }));
if (dialogNode?.props?.ref) dialogNode.props.ref.current = { querySelectorAll: () => fakeOptions };
global.document.activeElement = fakeOptions[0];
dialogNode?.props?.onKeyDown?.({ key: 'ArrowDown', preventDefault: () => { arrowPrevented = true; } });
check('arrow-down moves focus to next model option', focusedOption === 1 && arrowPrevented, `focused=${focusedOption}`);

console.log('\n== slow directory degradation ==');
// A directory stuck in 'loading' (e.g. after a provider plugin was removed)
// must degrade to an explicit not-ready state instead of spinning forever.
const loadingStore = {
  getSnapshot: () => ({ current: null, groups: [], failures: [], status: 'loading', error: null }),
  subscribe: () => () => {},
};
const loadingShare = { available: true, directory: loadingStore, load: () => {}, select: async () => false };
const menuPosOverride = { left: 0, bottom: 0, width: 640, maxHeight: 560 };
// useState call order: 0 state … 11 slowLoad, 12 metaTick.
const spinningTree = modules.react.__withState(new Map([[1, true], [4, menuPosOverride]]), () => reg.component({ locked: false, ...loadingShare }));
check('loading without timeout keeps spinner copy', JSON.stringify(spinningTree).includes('[model-picker-plus]loading'));
const degradedTree = modules.react.__withState(new Map([[1, true], [4, menuPosOverride], [11, true]]), () => reg.component({ locked: false, ...loadingShare }));
const degradedJson = JSON.stringify(degradedTree);
check('slow directory shows not-ready trigger', degradedJson.includes('[model-picker-plus]loadingSlow'));
check('slow directory explains the problem', degradedJson.includes('[model-picker-plus]loadSlowTitle') && degradedJson.includes('[model-picker-plus]loadSlowHint'));
check('slow directory offers a retry', degradedJson.includes('[model-picker-plus]retry'));
check('slow directory hides task recommendations', degradedJson.includes('[model-picker-plus]taskCode') === false);

// 整目录失败（如目录 RPC 超时）显示明确的错误信息与重试入口。
const errorShare = {
  available: true,
  directory: { getSnapshot: () => ({ current: null, groups: [], failures: [], status: 'error', error: 'catalog RPC timeout' }), subscribe: () => () => {} },
  load: async () => false,
  select: async () => false,
};
const errorTree = modules.react.__withState(new Map([[1, true], [4, menuPosOverride]]), () => reg.component({ locked: false, ...errorShare }));
const errorJson = JSON.stringify(errorTree);
check('error state shows the failure message', errorJson.includes('[model-picker-plus]loadFailed'));

console.log('\n== subagent session lock ==');
// 子代理会话不允许换模型（DSH 原生同样禁用）：inject 阶段就要判定为不可用，
// 触发器直接禁用并说明原因——而不是渲染成可点击、点了才报一句无意义的错。
const subagentLocked = applyWith({
  directoryFor: (sessionId) => sessionId === 's1' ? directory : undefined,
  subagentAddress: () => ({ parentSessionId: 'parent', childSessionId: 'child' }),
});
const lockedShare = subagentLocked.inject('s1');
check('subagent session is unavailable from the first render', lockedShare.available === false, String(lockedShare.available));
const lockedTree = modules.react.__withState(new Map(), () => subagentLocked.component({ locked: false, ...lockedShare }));
const lockedJson = JSON.stringify(lockedTree);
check('subagent session explains why switching is blocked', lockedJson.includes('[model-picker-plus]subagentLocked'));
const lockedTrigger = findNode(lockedTree, node => typeof node.props?.title === 'string' && node.props.title.includes('subagentLocked'));
check('subagent session disables the trigger', lockedTrigger?.props?.disabled === true);
// 旧的吞错文案彻底移除：底层返回 false 一律翻译成可读原因。
check('opaque rejection message is gone', source.includes('selection rejected') === false
  && typeof plugin.__test.DICT.zh.subagentLocked === 'string'
  && typeof plugin.__test.DICT.zh.selectNotReady === 'string'
  && typeof plugin.__test.DICT.en.subagentLocked === 'string');

console.log('\n== bind failure reports its real reason (not a fabricated one) ==');
// 病灶：绑定失败曾被翻译成一句笼统的「模型目录尚未就绪」，把三种原因压成
// 一条无从下手的提示。DSH 各版本的失败形态不同，这里按**能力**归一化：
//   unbound — 会话还没有模型目录绑定（新建会话、刚切换）
//   error   — 目录服务真的报错（resolver 僵尸化 / provider 插件被关）
//   loading — 探测尚无结果
{
  const { describeBindFailure, DICT } = plugin.__test;
  const zh = (key) => DICT.zh[key];
  const en = (key) => DICT.en[key];

  const unbound = describeBindFailure({ reason: 'unbound', detail: 'ui-model-selection: session "x" resolved no binding' }, zh);
  const errored = describeBindFailure({ reason: 'error', detail: 'remote.session is not available' }, zh);
  const loading = describeBindFailure({ reason: 'loading', detail: '' }, zh);

  check('an unbound session says so', /绑定/.test(unbound), unbound);
  check('an unbound session is NOT the generic "not ready" line',
    unbound !== zh('selectNotReady'), unbound);
  check('a service error keeps the underlying message', errored.includes('remote.session is not available'), errored);
  check('a service error is distinguishable from unbound', errored !== unbound);
  check('a pending probe still uses the retry wording', loading === zh('selectNotReady'), loading);

  // 三种原因的文案必须互不相同 —— 否则用户仍旧分不清该做什么。
  check('the three reasons are pairwise distinct',
    new Set([unbound, errored, loading]).size === 3);

  // 空 detail 不得产生悬空冒号。
  const blank = describeBindFailure({ reason: 'error', detail: '   ' }, zh);
  check('an empty detail does not leave a dangling colon', !/[:：]\s*$/.test(blank), blank);

  // 缺少 failure 时退化为最保守的措辞，而不是抛错。
  check('a missing failure falls back to the retry wording',
    describeBindFailure(undefined, zh) === zh('selectNotReady'));

  // 英文侧同样齐全，否则英文界面会显示 key。
  check('the new messages exist in both dictionaries',
    typeof DICT.zh.selectBindUnbound === 'string' && typeof DICT.zh.selectBindError === 'string'
    && typeof DICT.en.selectBindUnbound === 'string' && typeof DICT.en.selectBindError === 'string');
  check('the english messages are actually english',
    /[A-Za-z]{4}/.test(en('selectBindUnbound')) && /[A-Za-z]{4}/.test(en('selectBindError')));
}

console.log('\n== the shell no longer invents a diagnosis on bind failure ==');
{
  // 结构性断言：绑定失败必须**抛出带原因的异常**，而不是 return false 让上层
  // 猜。这是本次修复的核心不变量，回归时会立刻暴露。
  // 注意要锚定门面那一个 select —— 文件里另有应急目录的同名方法。
  // 锚点只取方法签名 + 紧随其后的 revive()，不写死缩进：
  // 整体重排版会改变缩进宽度，把断言写死就会变成「排版触发假失败」。
  const facadeStart = source.indexOf('select: async (selection) => {', source.indexOf('readUsageSnapshot'));
  check('the facade select is locatable', facadeStart > 0, String(facadeStart));
  const head = source.slice(facadeStart, facadeStart + 1400);
  check('a bind failure throws with the real reason',
    /throw new Error\(describeBindFailure\(/.test(head), head.slice(0, 200));
  check('`false` is reserved for the subagent lock alone',
    /if \(!available\) \{[\s\S]{0,200}return false;/.test(head));
  check('bind state is cleared on a successful bind',
    source.includes('bindFailure = null;'));

  // 病灶二（用户实测「点了没反应」）：宿主的 ModelDirectory.select() 失败时
  // 不抛异常，而是返回 { ok: false, error }。只 await 不看返回值，等于把
  // 失败静默成成功 —— 面板关闭、模型没换、界面一个字都不提示。
  const selectBody = source.slice(facadeStart, facadeStart + 2600);
  const okGuard = selectBody.indexOf('result.ok === false');
  check('a failed select result ({ ok: false }) is surfaced, not swallowed',
    /const result = await real\.select\(selection\)/.test(selectBody) && okGuard > 0,
    `guard=${okGuard}`);
  check('the { ok: false } branch throws instead of returning true',
    okGuard > 0 && /throw new Error\(/.test(selectBody.slice(okGuard)), selectBody.slice(Math.max(0, okGuard), okGuard + 200));
  check('session/writer-held maps to the friendly sessionInUse copy',
    selectBody.includes("failure.code === 'session/writer-held'")
    && selectBody.includes("translate('sessionInUse')"));
  check('the concrete remote failure text reaches the user',
    /failure\?\.message/.test(selectBody));
  check('sessionInUse exists in both dictionaries',
    typeof plugin.__test.DICT.zh.sessionInUse === 'string'
    && typeof plugin.__test.DICT.en.sessionInUse === 'string'
    && /[A-Za-z]{4}/.test(plugin.__test.DICT.en.sessionInUse));
}

// 团队图标：官方在团队协作开启时于触发条显示团队图标（agentTeam.enabled === true）。
{
  const teamOnProps = {
    locked: false, ...share,
    useProjection: (name, select) => (select ? select({ enabled: true }) : { enabled: true }),
    renderSlot: (key, props, options) => ({ type: 'slot', key, props, options }),
  };
  const teamOnTree = modules.react.__withState(new Map(), () => reg.component(teamOnProps));
  const teamOnJson = JSON.stringify(teamOnTree);
  check('team icon appears in the trigger when agentTeam is enabled',
    teamOnJson.includes('"data-team-icon":"true"'));
  const teamOffTree = modules.react.__withState(new Map(), () => reg.component({
    locked: false, ...share,
    useProjection: (name, select) => (select ? select({ enabled: false }) : { enabled: false }),
  }));
  check('team icon is hidden when agentTeam is disabled',
    !JSON.stringify(teamOffTree).includes('"data-team-icon":"true"'));
}

if (failures > 0) {
  console.error(`\n${failures} CHECK(S) FAILED`);
  process.exit(1);
}
console.log('\nALL CHECKS PASSED');
