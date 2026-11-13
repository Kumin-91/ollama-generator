const assert = require('node:assert/strict');
const { LMStudioClient } = require('@lmstudio/sdk');
const { predict } = require('../../dist/generator.js');
const { owner, name } = require('../../manifest.json');
const { plugins } = require('./sdk-contracts.cjs');

function loopHarness(options = {}) {
  const updates = [], requests = [], confirmations = [], calls = [], disposed = [];
  const wireErrors = [];
  let receive, resolve;
  const done = new Promise(value => { resolve = value; });
  const providers = options.providers ?? [];
  const port = {
    createChannel(endpoint, parameter, listener) {
      if (endpoint === 'setPredictionLoopHandler') {
        receive = listener;
        return { send: packet => resolve(packet) };
      }
      assert.equal(endpoint, 'startToolUseSession');
      const provider = providers.find(value => value.identifier === parameter.pluginIdentifier);
      assert.ok(provider);
      queueMicrotask(() => listener({ type: 'sessionReady', toolDefinitions: provider.tools }));
      return {
        onError: {subscribeOnce() {}}, onClose: {subscribeOnce() {}},
        send(packet) {
          if (packet.type === 'discardSession') { disposed.push(provider.identifier); return; }
          if (packet.type === 'abortToolCall') return;
          assert.equal(packet.type, 'callTool');
          calls.push({...packet, pluginIdentifier: provider.identifier});
          Promise.resolve().then(() => options.invoke
            ? options.invoke(packet, provider)
            : {result: 'ok'}).then(
            result => listener({type:'toolCallComplete',callId:packet.callId,result}),
            error => listener({type:'toolCallError',callId:packet.callId,error:{title:error.message,rootTitle:error.message}}),
          );
        },
      };
    },
    async callRpc(endpoint, parameter) {
      const contract=plugins.getRpcEndpoint(endpoint);
      assert.ok(contract,`Unknown SDK endpoint: ${endpoint}`);
      const checked=contract.parameter.safeParse(parameter);
      if(!checked.success){wireErrors.push({endpoint,issues:checked.error.issues});throw checked.error;}
      requests.push({endpoint, parameter});
      switch (endpoint) {
        case 'processingGetOrLoadTokenSource': return {tokenSourceIdentifier: options.source ?? {type:'generator',pluginIdentifier:`dev/${owner}/${name}`}};
        case 'processingPullHistory': return options.history ?? {messages:[{role:'user',content:[{type:'text',text:'Reply OK.'}]}]};
        case 'processingHandleUpdate': updates.push(parameter.update); options.onUpdate?.(parameter.update); return;
        case 'processingNeedsNaming': return options.needsNaming ?? false;
        case 'processingSuggestName': return options.suggestName?.(parameter.name);
        case 'processingHandleRequest':
          confirmations.push(parameter.request);
          return {response:{type:parameter.request.type,result:await (options.confirm?.(parameter.request) ?? {type:'allow'})}};
        default: assert.fail(`Unexpected SDK RPC: ${endpoint}`);
      }
    },
    async [Symbol.asyncDispose]() {},
  };
  const client = new LMStudioClient({disableConnection:true,
    logger:{info(){},debug(){},log(){},warn(){},error(){}},
    llmPort:port,embeddingPort:port,systemPort:port,diagnosticsPort:port,filesPort:port,repositoryPort:port,pluginsPort:port,
  });
  return {
    client, updates, requests, confirmations, calls, disposed,
    abort() { receive({type:'abort',taskId:'loop-check'}); },
    close: () => client[Symbol.asyncDispose](),
    async run(handler = predict) {
      client.plugins.getSelfRegistrationHost().setPredictionLoopHandler(handler);
      const global = {serverUrl:'https://ollama.test',apiKey:'',thinking:'default',contextUsage:false,...options.config};
      receive({type:'handlePredictionLoop',taskId:'loop-check',pci:'test-process',token:'test-token',config:{fields:[]},
        pluginConfig:{fields:[{key:'model',value:options.model ?? 'test:latest'}]},
        globalPluginConfig:{fields:Object.entries(global).map(([key,value])=>({key,value}))},
        workingDirectoryPath:null,
        enabledPluginInfos:providers.map(provider=>({identifier:provider.identifier,isDev:false,isTrusted:true,
          hasPromptPreprocessor:false,hasPredictionLoopHandler:false,hasToolsProvider:true,hasGenerator:false})),
      });
      const result=await done;
      assert.deepEqual(wireErrors,[],JSON.stringify(wireErrors));
      return result;
    },
  };
}
module.exports = {loopHarness};
