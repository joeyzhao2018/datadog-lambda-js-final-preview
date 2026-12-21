import { Context, Handler } from "aws-lambda";

import { datadogLambdaVersion } from "./constants";

import { getLambdaFacade, initializeColdStartCapture, LambdaConfig, TraceHeaders } from "./facade";
import { Logger, LogLevel, setLogger, setLogLevel } from "./utils";

// Request capture before the tracer or customer modules load, as the existing shim does.
initializeColdStartCapture();

// Backwards-compatible type export, TODO deprecate in next major.
export { TraceHeaders };
export { Logger, LogLevel, setLogger, setLogLevel } from "./utils";

// ---------------------------------------------------------------------------
// Environment-variable constants.
//
// These stay here because they are part of the published surface: onboarding
// tooling, the Serverless Framework plugin and the CDK constructs import them
// by name. dd-trace owns what the variables *do*; the shim owns their spelling.
// ---------------------------------------------------------------------------
export const apiKeyEnvVar = "DD_API_KEY";
export const apiKeyKMSEnvVar = "DD_KMS_API_KEY";
export const apiKeySecretARNEnvVar = "DD_API_KEY_SECRET_ARN";
export const captureLambdaPayloadEnvVar = "DD_CAPTURE_LAMBDA_PAYLOAD";
export const captureLambdaPayloadMaxDepthEnvVar = "DD_CAPTURE_LAMBDA_PAYLOAD_MAX_DEPTH";
export const traceManagedServicesEnvVar = "DD_TRACE_MANAGED_SERVICES";
export const siteURLEnvVar = "DD_SITE";
export const logLevelEnvVar = "DD_LOG_LEVEL";
export const logForwardingEnvVar = "DD_FLUSH_TO_LOG";
export const logInjectionEnvVar = "DD_LOGS_INJECTION";
export const enhancedMetricsEnvVar = "DD_ENHANCED_METRICS";
export const datadogHandlerEnvVar = "DD_LAMBDA_HANDLER";
export const lambdaTaskRootEnvVar = "LAMBDA_TASK_ROOT";
export const mergeXrayTracesEnvVar = "DD_MERGE_XRAY_TRACES";
export const traceExtractorEnvVar = "DD_TRACE_EXTRACTOR";
export const defaultSiteURL = "datadoghq.com";
export const encodeAuthorizerContextEnvVar = "DD_ENCODE_AUTHORIZER_CONTEXT";
export const decodeAuthorizerContextEnvVar = "DD_DECODE_AUTHORIZER_CONTEXT";
export const coldStartTracingEnvVar = "DD_COLD_START_TRACING";
export const minColdStartTraceDurationEnvVar = "DD_MIN_COLD_START_DURATION";
export const coldStartTraceSkipLibEnvVar = "DD_COLD_START_TRACE_SKIP_LIB";
export const localTestingEnvVar = "DD_LOCAL_TESTING";
export const addSpanPointersEnvVar = "DD_TRACE_AWS_ADD_SPAN_POINTERS";
export const dataStreamsEnabledEnvVar = "DD_DATA_STREAMS_ENABLED";
export const appsecEnabledEnvVar = "DD_APPSEC_ENABLED";

// Applied at import, not in `datadog()`: the layer's startup logs (tracer init,
// loader registration, extractor loading) all run before the handler is
// wrapped. Same reading as 12.x — only "debug" turns debug logs on — and an
// explicit `debugLogging` passed to `datadog()` still wins.
if (getEnvValue(logLevelEnvVar, "ERROR").toLowerCase() === "debug") {
  setLogLevel(LogLevel.DEBUG);
}

interface GlobalConfig {
  /** Whether to log extra information. @default false */
  debugLogging: boolean;
  /** Whether to force the `datadog()` wrapper to always wrap. @default false */
  forceWrap: boolean;
  /** Custom logger used by the shim-owned loader and failure path. */
  logger?: Logger;
}

/**
 * Configuration options for Datadog's Lambda wrapper.
 *
 * Config describes resolved source defaults. datadog() accepts partial overrides
 * and resolves legacy environment values before calling the native facade.
 */
export type Config = LambdaConfig & GlobalConfig;

/**
 * Wraps an AWS Lambda handler to add Datadog tracing and metrics.
 *
 * The heavy lifting happens in dd-trace. This function exists so that
 * `import { datadog } from "datadog-lambda-js"` keeps working, and so that
 * manual wrapping stays a supported entry point alongside the layer.
 *
 * ```javascript
 * const { datadog } = require("datadog-lambda-js");
 * exports.handler = datadog(async (event) => ({ statusCode: 200 }));
 * ```
 */
export function datadog<TEvent, TResult>(
  handler: Handler<TEvent, TResult> | any,
  config?: Partial<Config>,
): Handler<TEvent, TResult> | any {
  const finalConfig = getConfig(config);
  if (handler._ddWrapped !== undefined && !finalConfig.forceWrap) return handler;
  setLogLevel(finalConfig.debugLogging ? LogLevel.DEBUG : LogLevel.ERROR);
  if (finalConfig.logger) setLogger(finalConfig.logger);
  return getLambdaFacade().wrap(handler, finalConfig, { ...shimConfig, userConfig: config });
}

/** Submits a custom distribution metric. */
export function sendDistributionMetric(name: string, value: number, ...tags: string[]): void {
  getLambdaFacade().sendDistributionMetric(name, value, ...tags);
}

/** Submits a custom distribution metric with an explicit timestamp. */
export function sendDistributionMetricWithDate(name: string, value: number, metricTime: Date, ...tags: string[]): void {
  getLambdaFacade().sendDistributionMetricWithDate(name, value, metricTime, ...tags);
}

/**
 * The historical default configuration.
 *
 * The source normalizer reuses this object when options are omitted, retaining
 * default mutation and `datadog(handler, { ...defaultConfig, x })` behavior.
 */
export const defaultConfig: Config = {
  apiKey: "",
  apiKeyKMS: "",
  apiKeySecretARN: "",
  autoPatchHTTP: true,
  shouldRetryMetrics: false,
  captureLambdaPayload: false,
  captureLambdaPayloadMaxDepth: 10,
  createInferredSpan: true,
  debugLogging: false,
  encodeAuthorizerContext: true,
  decodeAuthorizerContext: true,
  enhancedMetrics: true,
  forceWrap: false,
  injectLogContext: true,
  logForwarding: false,
  mergeDatadogXrayTraces: false,
  siteURL: "",
  minColdStartTraceDuration: 3,
  coldStartTraceSkipLib: "",
  localTesting: false,
  addSpanPointers: true,
  dataStreamsEnabled: false,
  appsecEnabled: false,
};

const shimConfig = { datadogLambdaVersion, getConfig };

/**
 * Splits Lambda handler arguments into their named parts.
 *
 * Kept because handler-loading integrations import it. Pure and cheap, so there
 * is no reason to make callers reimplement it.
 */
export function extractArgs<TEvent>(isResponseStreamFunction: boolean, ...args: any[]) {
  const context: Context = isResponseStreamFunction
    ? args[2]
    : args.length > 0
      ? (args[1] as Context)
      : ({} as Context);
  const event: TEvent = args[0];
  const responseStream: any = isResponseStreamFunction ? args[1] : undefined;
  return { context, event, responseStream };
}

/** Returns the Datadog propagation headers for the active invocation. */
export function getTraceHeaders(): Partial<TraceHeaders> {
  return getLambdaFacade().getTraceHeaders();
}

/** Preserves the source wrapper's defaults, coercions and shared-object lifetime. */
function getConfig(userConfig?: Partial<Config>): Config {
  let config: Config;

  if (userConfig === undefined) {
    config = defaultConfig;
  } else {
    config = {
      ...defaultConfig,
      ...userConfig,
    };
  }
  if (config.apiKey === "") {
    config.apiKey = getEnvValue(apiKeyEnvVar, "");
  }

  if (config.siteURL === "") {
    config.siteURL = getEnvValue(siteURLEnvVar, defaultSiteURL);
  }

  if (config.apiKeyKMS === "") {
    config.apiKeyKMS = getEnvValue(apiKeyKMSEnvVar, "");
  }

  if (config.apiKeySecretARN === "") {
    config.apiKeySecretARN = getEnvValue(apiKeySecretARNEnvVar, "");
  }

  if (userConfig === undefined || userConfig.injectLogContext === undefined) {
    const result = getEnvValue(logInjectionEnvVar, "true").toLowerCase();
    config.injectLogContext = result === "true";
  }

  if (userConfig === undefined || userConfig.debugLogging === undefined) {
    const result = getEnvValue(logLevelEnvVar, "ERROR").toLowerCase();
    config.debugLogging = result === "debug";
  }
  if (userConfig === undefined || userConfig.logForwarding === undefined) {
    const result = getEnvValue(logForwardingEnvVar, "false").toLowerCase();
    config.logForwarding = result === "true";
  }
  if (userConfig === undefined || userConfig.enhancedMetrics === undefined) {
    const result = getEnvValue(enhancedMetricsEnvVar, "true").toLowerCase();
    config.enhancedMetrics = result === "true";
  }
  if (userConfig === undefined || userConfig.mergeDatadogXrayTraces === undefined) {
    const result = getEnvValue(mergeXrayTracesEnvVar, "false").toLowerCase();
    config.mergeDatadogXrayTraces = result === "true";
  }

  if (userConfig === undefined || userConfig.captureLambdaPayload === undefined) {
    const result = getEnvValue(captureLambdaPayloadEnvVar, "false").toLowerCase();
    config.captureLambdaPayload = result === "true";
  }

  if (userConfig === undefined || userConfig.createInferredSpan === undefined) {
    const result = getEnvValue(traceManagedServicesEnvVar, "true").toLowerCase();
    config.createInferredSpan = result === "true";
  }

  if (userConfig === undefined || userConfig.encodeAuthorizerContext === undefined) {
    const result = getEnvValue(encodeAuthorizerContextEnvVar, "true").toLowerCase();
    config.encodeAuthorizerContext = result === "true";
  }

  if (userConfig === undefined || userConfig.decodeAuthorizerContext === undefined) {
    const result = getEnvValue(decodeAuthorizerContextEnvVar, "true").toLowerCase();
    config.decodeAuthorizerContext = result === "true";
  }

  if (userConfig === undefined || userConfig.minColdStartTraceDuration === undefined) {
    config.minColdStartTraceDuration = Number(getEnvValue(minColdStartTraceDurationEnvVar, "3"));
  }

  if (userConfig === undefined || userConfig.minColdStartTraceDuration === undefined) {
    config.coldStartTraceSkipLib = getEnvValue(coldStartTraceSkipLibEnvVar, "./opentracing/tracer");
  }

  if (userConfig === undefined || userConfig.captureLambdaPayloadMaxDepth === undefined) {
    config.captureLambdaPayloadMaxDepth = Number(getEnvValue(captureLambdaPayloadMaxDepthEnvVar, "10"));
  }

  if (userConfig === undefined || userConfig.localTesting === undefined) {
    const result = getEnvValue(localTestingEnvVar, "false").toLowerCase();
    // TODO deprecate 1 for truthy, this shouldn't have been allowed
    // but the extension allows it, so we must as well
    // @ts-ignore-next-line
    config.localTesting = result === "true" || result === "1";
  }

  if (userConfig === undefined || userConfig.addSpanPointers === undefined) {
    const result = getEnvValue(addSpanPointersEnvVar, "true").toLowerCase();
    config.addSpanPointers = result === "true";
  }

  if (userConfig === undefined || userConfig.dataStreamsEnabled === undefined) {
    const result = getEnvValue(dataStreamsEnabledEnvVar, "false").toLowerCase();
    const validEnabledValues = new Set(["true", "1", "yes", "y", "on"]);
    config.dataStreamsEnabled = validEnabledValues.has(result);
  }

  if (userConfig === undefined || userConfig.appsecEnabled === undefined) {
    const result = getEnvValue(appsecEnabledEnvVar, "false").toLowerCase();
    config.appsecEnabled = result === "true" || result === "1";
  }

  return config;
}

/**
 * Reads one environment value.
 *
 * Retained because `handler.mjs` needs it before dd-trace is initialized, and
 * because it has always been exported.
 */
export function getEnvValue(key: string, defaultValue: string): string {
  const value = process.env[key];
  return value !== undefined ? value : defaultValue;
}

/**
 * Reports a handler that could not be loaded.
 *
 * Shim-owned because the failure happens during module evaluation, before any
 * invocation reaches dd-trace's lifecycle — there is no invocation to hang the
 * error off, so dd-trace cannot observe this on its own. The shim detects it
 * and dd-trace renders it.
 */
export function emitTelemetryOnErrorOutsideHandler(
  error: Error,
  functionName: string,
  startTime: number,
): Promise<void> {
  try {
    return getLambdaFacade().reportInitFailure({ error, functionName, startTime }, shimConfig);
  } catch (error) {
    // Keep the public Promise contract when facade resolution fails synchronously.
    return Promise.reject(error);
  }
}
