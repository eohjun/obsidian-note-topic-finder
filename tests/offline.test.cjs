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
    models: { claude: 'claude-haiku-4-5' },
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
  assert.equal(data.ai.featureModels['permanent-note'].model, 'claude-sonnet-5-5');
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
  assert.equal(JSON.parse(calls[0].body).model, 'claude-sonnet-5-5');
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
  let reject = false;
  const api = load(`
    export * from './src/core/adapters/llm';
    export * from 'obsidian-llm-shared';
  `, { requestUrl: async req => {
    calls.push(req);
    if (reject) return { json: {
      choices: [{ finish_reason: 'length', message: { content: 'partial' } }],
      stop_reason: 'refusal', content: [{ type: 'text', text: 'partial' }],
      candidates: [{ finishReason: 'SAFETY', content: { parts: [{ text: 'partial' }] } }],
    } };
    return { json: {
      data: [], models: [], choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
      stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }],
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }],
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
    assert.equal(calls[0].url, endpoint + '/models');
    const request = calls[1];
    const payload = JSON.parse(request.body);
    if (id === 'gemini') {
      assert.equal(request.url, api.getGeminiGenerateUrl(defaultModel));
      for (const call of calls) {
        assert.equal(call.headers['x-goog-api-key'], 'fixture');
        assert.ok(!call.url.includes('?'));
      }
      assert.ok(!('temperature' in payload.generationConfig));
      assert.equal(payload.systemInstruction.parts[0].text, 'system');
    } else {
      assert.equal(payload.model, defaultModel);
      assert.equal(request.url, endpoint + (id === 'claude' ? '/messages' : '/chat/completions'));
      assert.equal(request.headers[id === 'claude' ? 'x-api-key' : 'Authorization'],
        id === 'claude' ? 'fixture' : 'Bearer fixture');
      assert.ok(!('temperature' in payload));
      if (id === 'claude') {
        assert.equal(payload.system, 'system');
        assert.equal(payload.thinking.type, 'adaptive');
        for (const call of calls) assert.equal(call.headers['anthropic-version'], '2026-10-21');
      } else {
        assert.deepEqual(payload.messages, messages);
        assert.ok(payload.max_completion_tokens > 0);
        if (id === 'openai') assert.equal(payload.reasoning_effort, 'none');
        if (id === 'grok') assert.equal(endpoint, 'https://api.grok.com/v1');
      }
    }
    reject = true;
    const failed = await adapter.generateText(messages, 'fixture');
    assert.equal(failed.success, false);
    assert.ok(!failed.content);
    reject = false;
  }
});

test('Grok global and feature choices survive reload independently, including custom IDs', async () => {
  const calls = [];
  const api = fixture(async req => {
    calls.push(JSON.parse(req.body));
    return { json: { choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] } };
  });
  const plugin = new api.Plugin();
  const old = 'grok-4-1-fast-non-reasoning';
  const custom = 'custom/Example';
  let data = { ai: {
    provider: 'grok', apiKeys: { grok: 'fixture' }, models: { grok: old, openai: custom },
    featureModels: {
      'content-analysis': { provider: 'grok', model: old, extra: 7 },
      'permanent-note': { provider: 'grok', model: 'grok-4-1-fast' },
    },
  }, other: 'keep' };
  let writes = 0;
  plugin.loadData = async () => structuredClone(data);
  plugin.saveData = async value => { writes++; data = structuredClone(value); };
  await plugin.loadSettings();
  await plugin.loadSettings();
  assert.equal(writes, 1);
  assert.equal(data.other, 'keep');
  assert.deepEqual(data.ai.models, { grok: 'grok-4.3', openai: custom });
  assert.equal(data.ai.featureModels['content-analysis'].extra, 7);
  const service = new api.AIService(plugin.settings.ai);
  api.createAllProviders().forEach(p => service.registerProvider(p));
  await service.simpleGenerate('global');
  await service.simpleGenerateForFeature('content-analysis', 'analysis');
  await service.simpleGenerateForFeature('permanent-note', 'suggest');
  await service.simpleGenerateForFeature('content-analysis', 'override', undefined, { model: 'grok-4.7' });
  assert.deepEqual(calls.map(b => b.reasoning_effort), ['none', 'none', undefined, undefined]);
  assert.deepEqual(calls.map(b => b.model), ['grok-4.3', 'grok-4.3', 'grok-4.3', 'grok-4.7']);
  data.ai.featureModels['permanent-note'].model = custom;
  await plugin.loadSettings();
  assert.equal(writes, 1);
  assert.equal(plugin.settings.ai.featureModels['permanent-note'].model, custom);
});

test('unpriced custom requests stay available without a limit and never count as free', async () => {
  let calls = 0;
  const api = fixture(async req => {
    calls++;
    assert.equal(JSON.parse(req.body).model, 'private-model');
    return { json: { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] } };
  });
  const settings = { provider: 'openai', models: { openai: 'private-model' }, apiKeys: { openai: 'fixture' } };
  const service = new api.AIService(settings);
  api.createAllProviders().forEach(p => service.registerProvider(p));
  assert.equal((await service.simpleGenerate('test')).success, true);
  assert.equal(service.estimateCost(10, 20), null);
  const costs = new api.CostTracker(1);
  costs.trackUsage('openai', 'private-model', 10, 20);
  assert.equal(costs.getCurrentMonthSpend(), null);
  assert.equal(costs.getSummary().totalCost, null);
  settings.budgetLimit = 1;
  await assert.rejects(service.simpleGenerate('test', undefined, {}, 0), /unknown/);
  settings.models.openai = api.AI_PROVIDERS.openai.defaultModel;
  await assert.rejects(service.simpleGenerateForFeature('content-analysis', 'test', undefined, {}, costs.getCurrentMonthSpend()), /unknown/);
  assert.equal(calls, 1);
});

test('refused generation still accounts for Grok reasoning and long input prices', async () => {
  const api = fixture(async () => ({ json: {
    choices: [{ finish_reason: 'stop', message: { refusal: 'no', content: 'partial' } }],
    usage: { prompt_tokens: 200000, completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 80 } },
  } }));
  const service = new api.AIService({ provider: 'grok', models: { grok: 'grok-4.3' }, apiKeys: { grok: 'fixture' } });
  api.createAllProviders().forEach(p => service.registerProvider(p));
  const costs = new api.CostTracker();
  const result = await new api.AnalyzeContentUseCase(service, costs).execute({ sourceType: 'text', content: 'fixture' });
  assert.equal(result.success, false);
  assert.match(result.error, /refused/);
  assert.equal(costs.getSummary().totalOutputTokens, 100);
  assert.equal(costs.getCurrentMonthSpend(), 0.5005);
  assert.equal(api.calculateCost('gpt-5.4-mini', 300000, 100), 0.60075);
});
