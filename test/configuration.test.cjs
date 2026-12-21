const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const { test } = require("node:test");
const ts = require("typescript");

const root = path.resolve(__dirname, "..");
const fixture = fs.readFileSync(path.join(__dirname, "fixtures/released-index.ts"), "utf8");
const optionsTS = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021, esModuleInterop: true };
const sourceIndex = ts.transpileModule(
  fixture.replace('export { DatadogTraceHeaders as TraceHeaders } from "./trace/context/extractor";', ""),
  { compilerOptions: optionsTS },
).outputText;
function instance(source) {
  const state = {};
  const log = { LogLevel: { DEBUG: 0, ERROR: 1 }, setLogLevel() {}, setLogger() {} };
  const facade = {
    wrap(handler, config, metadata) {
      assert.equal(metadata.datadogLambdaVersion, "published-layer-version");
      state.config = config;
      return handler;
    },
  };
  const dependencies = source
    ? {
        "./utils": { ...log, isManagedInstancesMode: () => false, promisifiedHandler: (fn) => fn },
        "./constants": {
          HANDLER_STREAMING: Symbol.for("aws.lambda.runtime.handler.streaming"),
          STREAM_RESPONSE: "response",
        },
        "./metrics": { MetricsQueue: class {}, KMSService: class {}, MetricsListener: class {} },
        "./trace": {
          TraceListener: class {
            constructor(config) {
              state.config = config;
            }
          },
        },
        "./runtime": { subscribeToDC() {} },
        "./metrics/enhanced-metrics": {},
        "./trace/span-wrapper": {},
        "./trace/context/extractor": {},
        "./trace/tracer-wrapper": {},
      }
    : {
        "./utils": log,
        "./constants": { datadogLambdaVersion: "published-layer-version" },
        "./facade": { getLambdaFacade: () => facade, initializeColdStartCapture() {} },
      };
  const mod = new Module(path.join(root, "dist", "config-test.js"), module);
  mod.require = (request) => {
    assert.ok(Object.hasOwn(dependencies, request), request);
    return dependencies[request];
  };
  mod._compile(
    source ? sourceIndex : fs.readFileSync(path.join(root, "dist/index.js"), "utf8"),
    (mod.filename = mod.id),
  );
  return { shim: mod.exports, state };
}
function environment(values, fn) {
  const saved = { ...process.env };
  try {
    for (const key of Object.keys(process.env)) if (/^(DD_|AWS_|LAMBDA_|OTEL_)/.test(key)) delete process.env[key];
    Object.assign(process.env, values);
    return fn();
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}
const options = {
  apiKey: "DD_API_KEY",
  apiKeyKMS: "DD_KMS_API_KEY",
  apiKeySecretARN: "DD_API_KEY_SECRET_ARN",
  siteURL: "DD_SITE",
  injectLogContext: "DD_LOGS_INJECTION",
  debugLogging: "DD_LOG_LEVEL",
  logForwarding: "DD_FLUSH_TO_LOG",
  enhancedMetrics: "DD_ENHANCED_METRICS",
  mergeDatadogXrayTraces: "DD_MERGE_XRAY_TRACES",
  captureLambdaPayload: "DD_CAPTURE_LAMBDA_PAYLOAD",
  createInferredSpan: "DD_TRACE_MANAGED_SERVICES",
  encodeAuthorizerContext: "DD_ENCODE_AUTHORIZER_CONTEXT",
  decodeAuthorizerContext: "DD_DECODE_AUTHORIZER_CONTEXT",
  minColdStartTraceDuration: "DD_MIN_COLD_START_DURATION",
  coldStartTraceSkipLib: "DD_COLD_START_TRACE_SKIP_LIB",
  captureLambdaPayloadMaxDepth: "DD_CAPTURE_LAMBDA_PAYLOAD_MAX_DEPTH",
  localTesting: "DD_LOCAL_TESTING",
  addSpanPointers: "DD_TRACE_AWS_ADD_SPAN_POINTERS",
  dataStreamsEnabled: "DD_DATA_STREAMS_ENABLED",
  appsecEnabled: "DD_APPSEC_ENABLED",
};
const values = [
  undefined,
  "",
  "true",
  "TRUE",
  "false",
  "FALSE",
  "1",
  "0",
  "yes",
  "y",
  "on",
  "off",
  "junk",
  " debug ",
  "DeBuG",
  "-1",
  "2.5",
  "Infinity",
  " 3 ",
];

for (const [field, variable] of Object.entries(options)) {
  test(`source configuration precedence and coercion: ${field}`, () => {
    let comparisons = 0;
    for (const value of values) {
      for (const override of [
        undefined,
        {},
        { [field]: undefined },
        { [field]: false },
        { [field]: true },
        { [field]: "" },
        { [field]: 0 },
        { [field]: "explicit" },
      ]) {
        environment(value === undefined ? {} : { [variable]: value }, () => {
          const before = instance(true),
            after = instance(false);
          before.shim.datadog(() => {}, override);
          after.shim.datadog(() => {}, override);
          assert.deepEqual(
            after.state.config,
            before.state.config,
            `${variable}=${value}; override=${JSON.stringify(override)}`,
          );
          assert.deepEqual(after.shim.defaultConfig, before.shim.defaultConfig);
          comparisons++;
        });
      }
    }
    assert.equal(comparisons, 152);
  });
}
