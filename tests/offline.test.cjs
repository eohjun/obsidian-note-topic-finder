const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');

// Bundle the real adapters and shared registry, replacing only the Obsidian host.
function load(source, host = {}) {
  const { outputFiles } = buildSync({
    stdin: { contents: source, resolveDir: process.cwd() },
    external: ['obsidian'], bundle: true, format: 'cjs', write: false,
  });
  const mod = {};
  new Function('module', 'require', outputFiles[0].text)(mod, (name) => {
    assert.equal(name, 'obsidian');
    return host;
  });
  return mod.exports;
}

function fixture(requestUrl) {
  return load(`
    export { default as Plugin } from './src/main';
    export * from './src/core/application';
    export * from './src/core/adapters/llm';
    export * from './src/core/domain/constants/model-configs';
  `, { Plugin: class {}, PluginSettingTab: class {}, Modal: class {}, ItemView: class {}, requestUrl });
}

test('legacy partial settings retain keys and migrate both model stores once', async () => {
  const { Plugin, AIService, FEATURE_DEFAULT_MODELS, AI_PROVIDERS, getModelsByProvider } = fixture();
  const plugin = new Plugin();
  const ai = {
    provider: 'claude', apiKeys: { claude: 'fixture' },
    models: { claude: AI_PROVIDERS.openai.defaultModel },
    featureModels: {
      'content-analysis': { provider: 'gemini', model: 'gemini-3.1-flash-lite-preview' },
      'permanent-note': { provider: 'claude', model: 'claude-sonnet-4-6' },
    },
  };
  let data = { ai, outputFolder: 'keep' }, saves = 0;
  plugin.loadData = async () => structuredClone(data);
  plugin.saveData = async value => { data = structuredClone(value); saves++; };
  await plugin.loadSettings();
  await plugin.loadSettings();
  assert.equal(saves, 1);
  assert.equal(data.outputFolder, 'keep');
  assert.deepEqual(data.ai.apiKeys, ai.apiKeys);
  assert.equal(data.ai.models.claude, AI_PROVIDERS.claude.defaultModel);
  assert.deepEqual(data.ai.featureModels['permanent-note'], ai.featureModels['permanent-note']);
  assert.equal(data.ai.featureModels['content-analysis'].model, AI_PROVIDERS.gemini.defaultModel);
  for (const defaults of Object.values(FEATURE_DEFAULT_MODELS)) {
    for (const [provider, model] of Object.entries(defaults)) {
      assert.ok(getModelsByProvider(provider).some(m => m.id === model && !m.deprecated));
    }
  }
  data = { ai: { provider: 'claude', apiKeys: ai.apiKeys } };
  await plugin.loadSettings();
  const service = new AIService(plugin.settings.ai);
  assert.equal(service.getFeatureConfig('content-analysis').provider, 'claude');
});

test('feature selection reaches the wire and actual usage counts even on invalid output', async () => {
  const calls = [];
  const api = fixture(async req => {
    calls.push(req);
    if (req.url.includes('anthropic')) {
      const text = JSON.stringify({ suggestedTitle: 'A', summary: 'B', keyInsights: ['C'] });
      return { json: { content: [{ type: 'text', text }], usage: { input_tokens: 91, output_tokens: 9 } } };
    }
    return { json: { choices: [{ message: { content: 'invalid' } }], usage: { prompt_tokens: 5, completion_tokens: 7 } } };
  });
  const settings = {
    provider: 'openai', models: { openai: api.AI_PROVIDERS.openai.defaultModel },
    apiKeys: { openai: 'one', claude: 'two' },
    featureModels: { 'content-analysis': { provider: 'claude', model: 'claude-sonnet-4-6' } },
  };
  const service = new api.AIService(settings);
  api.createAllProviders().forEach(p => service.registerProvider(p));
  const costs = new api.CostTracker();
  const analyze = new api.AnalyzeContentUseCase(service, costs);
  const suggest = new api.SuggestNoteTopicsUseCase(service, costs);
  const input = { sourceType: 'text', content: 'fixture' };
  const analysis = await analyze.execute(input);
  assert.equal(calls[0].headers['x-api-key'], 'two');
  assert.equal(JSON.parse(calls[0].body).model, 'claude-sonnet-4-6');
  assert.equal(analysis.success, true);
  const suggestion = await suggest.execute({ analysisResult: analysis.result });
  assert.equal(suggestion.success, false);
  assert.equal(JSON.parse(calls[1].body).model, settings.models.openai);
  assert.equal(costs.getSummary().totalInputTokens, 96);
  assert.equal(costs.getSummary().totalOutputTokens, 16);
  assert.equal(costs.getCurrentSpend(), api.calculateCost('claude-sonnet-4-6', 91, 9) + api.calculateCost(settings.models.openai, 5, 7));
  settings.budgetLimit = costs.getCurrentSpend();
  assert.match((await analyze.execute(input)).error, /Budget/);
  assert.match((await suggest.execute({ analysisResult: analysis.result })).error, /Budget/);
  assert.equal(calls.length, 2);
});

test('cost estimate looks up the model ID', () => {
  const { AIService, AI_PROVIDERS, calculateCost } = fixture();
  const model = AI_PROVIDERS.openai.defaultModel;
  const service = new AIService({ provider: 'openai', models: { openai: model } });
  const expected = calculateCost(model, 1000, 10);
  assert.ok(expected > 0);
  assert.equal(service.estimateCost(1000, 10), expected);
});

test('monthly budget excludes old records and avoids scanning history per request', () => {
  const { CostTracker, AI_PROVIDERS } = fixture();
  const costs = new CostTracker(1);
  const now = new Date();
  const prior = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  costs.importRecords(JSON.stringify([{ timestamp: prior, cost: 2 }]));
  assert.equal(costs.isBudgetExceeded(), false);
  let scans = 0;
  const scan = costs.getSpendForPeriod.bind(costs);
  costs.getSpendForPeriod = (...args) => { scans++; return scan(...args); };
  for (let i = 0; i < 100; i++) costs.trackUsage('openai', AI_PROVIDERS.openai.defaultModel, 90, 10);
  assert.equal(scans, 0);
  assert.ok(costs.getCurrentMonthSpend() > 0);
  assert.equal(costs.getCurrentMonthSpend(), scan(new Date(now.getFullYear(), now.getMonth(), 1), new Date()));
  costs.clear();
  assert.equal(costs.getCurrentMonthSpend(), 0);
  costs.importRecords(JSON.stringify([{ timestamp: now, cost: 3 }]));
  assert.equal(costs.getCurrentMonthSpend(), 3);
});

test('each provider validates without generation and sends its shared default', async () => {
  const calls = [];
  const api = load(`
    export * from './src/core/adapters/llm';
    export * from 'obsidian-llm-shared';
  `, { requestUrl: async req => {
    calls.push(req);
    return { json: {
      data: [], models: [], choices: [{ message: { content: 'ok' } }],
      content: [{ type: 'text', text: 'ok' }],
      candidates: [{ content: { parts: [{ text: 'ok' }] } }],
    } };
  } });
  const messages = [{ role: 'system', content: 'system' }, { role: 'user', content: 'prompt' }];
  for (const id of ['claude', 'openai', 'grok', 'gemini']) {
    const { endpoint, defaultModel } = api.AI_PROVIDERS[id];
    calls.length = 0;
    const adapter = api.createLLMProvider(id);
    assert.equal(await adapter.testApiKey('fixture'), true);
    const response = await adapter.generateText(messages, 'fixture');
    assert.equal(response.content, 'ok');
    assert.deepEqual(calls.map(r => r.method), ['GET', 'POST']);
    assert.equal(calls[0].url.split('?')[0], endpoint + '/models');
    const request = calls[1];
    const payload = JSON.parse(request.body);
    if (id === 'gemini') {
      assert.equal(request.url, api.getGeminiGenerateUrl(defaultModel, 'fixture'));
      assert.equal(payload.systemInstruction.parts[0].text, 'system');
    } else {
      assert.equal(payload.model, defaultModel);
      assert.equal(request.url, endpoint + (id === 'claude' ? '/messages' : '/chat/completions'));
      assert.equal(request.headers[id === 'claude' ? 'x-api-key' : 'Authorization'],
        id === 'claude' ? 'fixture' : 'Bearer fixture');
      if (id === 'claude') assert.equal(payload.system, 'system');
      else assert.deepEqual(payload.messages, messages);
    }
  }
});
