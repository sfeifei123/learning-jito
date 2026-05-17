// Dependencies:
//   npm install @solana/web3.js axios http-proxy-agent https-proxy-agent

import axios, { type AxiosInstance } from "axios";
import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import { randomInt } from "node:crypto";
import { HttpProxyAgent } from "http-proxy-agent";
import { HttpsProxyAgent } from "https-proxy-agent";
import { PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";

export const JITO_DEFAULT_ENDPOINT = "slc.mainnet.block-engine.jito.wtf";

type RpcEnvelope<T> = { jsonrpc?: string; result?: T; id?: number; error?: unknown };
type WireBundleStatus = {
  bundle_id: string;
  transactions: string[];
  slot: number;
  confirmation_status?: string;
  confirmationStatus?: string;
  err: unknown;
};

export type JitoStatusContext = { slot: number };
export type JitoInflightBundleStatus = { bundle_id: string; status: string; landed_slot?: number };
export type JitoBundleStatus = {
  bundle_id: string;
  transactions: string[];
  slot: number;
  confirmation_status: string;
  err: unknown;
};
export type JitoTransactionResponse = { signature: string; bundleId?: string };

export const JITO_TIP_ACCOUNTS = [
  "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
  "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
  "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
  "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
] as const;

export const JITO_HTTP_POOL_MAX_IDLE_PER_HOST = 16;
export const JITO_HTTP_TIMEOUT_MS = 3_000;
export const JITO_HTTP_CONNECT_TIMEOUT_MS = 2_000;

let sharedClient: AxiosInstance | undefined;

export class JitoClient {
  private readonly host: string;
  private readonly client: AxiosInstance;

  private constructor(endpoint: string, client: AxiosInstance) {
    this.host = sanitizeEndpoint(endpoint);
    this.client = client;
  }

  static newDefault(): JitoClient {
    return JitoClient.new(JITO_DEFAULT_ENDPOINT);
  }

  static new(endpoint: string): JitoClient {
    return JitoClient.withClient(endpoint, defaultHttpClient());
  }

  static withClient(endpoint: string, client: AxiosInstance): JitoClient {
    return new JitoClient(endpoint, client);
  }

  endpoint(): string {
    return this.host;
  }

  async sendBundle(transactions: VersionedTransaction[], timeoutMs: number): Promise<string> {
    return this.sendBase64Bundle(transactions.map(serializeVersionedTransactionBase64), timeoutMs);
  }

  async sendBundleWithUuid(
    transactions: VersionedTransaction[],
    timeoutMs: number,
    apiToken?: string,
  ): Promise<string> {
    return this.sendBase64BundleWithUuid(
      transactions.map(serializeVersionedTransactionBase64),
      timeoutMs,
      apiToken,
    );
  }

  async sendLegacyBundle(transactions: Transaction[], timeoutMs: number): Promise<string> {
    return this.sendBase64Bundle(transactions.map(serializeLegacyTransactionBase64), timeoutMs);
  }

  async sendBase64Bundle(encodedTransactions: string[], timeoutMs: number): Promise<string> {
    return this.sendBase64BundleWithUuid(encodedTransactions, timeoutMs);
  }

  async sendBase64BundleWithUuid(
    encodedTransactions: string[],
    timeoutMs: number,
    apiToken?: string,
  ): Promise<string> {
    if (encodedTransactions.length === 0) {
      throw new Error("cannot send empty Jito bundle");
    }
    const body = await this.post<string>("/api/v1/bundles", "sendBundle", [
      encodedTransactions,
      { encoding: "base64" },
    ], timeoutMs, apiToken);
    return body;
  }

  async sendTransaction(
    transaction: VersionedTransaction,
    timeoutMs: number,
  ): Promise<JitoTransactionResponse> {
    return this.sendBase64Transaction(serializeVersionedTransactionBase64(transaction), timeoutMs);
  }

  async sendTransactionWithUuid(
    transaction: VersionedTransaction,
    timeoutMs: number,
    apiToken?: string,
  ): Promise<JitoTransactionResponse> {
    return this.sendBase64TransactionWithUuid(
      serializeVersionedTransactionBase64(transaction),
      timeoutMs,
      apiToken,
    );
  }

  async sendBase64Transaction(
    encodedTransaction: string,
    timeoutMs: number,
  ): Promise<JitoTransactionResponse> {
    return this.sendBase64TransactionWithUuid(encodedTransaction, timeoutMs);
  }

  async sendBase64TransactionWithUuid(
    encodedTransaction: string,
    timeoutMs: number,
    apiToken?: string,
  ): Promise<JitoTransactionResponse> {
    if (encodedTransaction.trim().length === 0) {
      throw new Error("cannot send empty Jito transaction");
    }
    const response = await this.rawPost<string>(
      `/api/v1/transactions?bundleOnly=true`,
      "sendTransaction",
      [encodedTransaction, { encoding: "base64" }],
      timeoutMs,
      apiToken,
    );
    return {
      signature: unwrapRpc(response.data, "sendTransaction"),
      bundleId: headerValue(response.headers["x-bundle-id"]),
    };
  }

  async getInflightBundleStatuses(
    bundleIds: string[],
    timeoutMs: number,
  ): Promise<[JitoStatusContext | undefined, JitoInflightBundleStatus[]]> {
    validateBundleIds(bundleIds, "getInflightBundleStatuses");
    const result = await this.post<{ context?: JitoStatusContext; value: JitoInflightBundleStatus[] } | undefined>(
      "/api/v1/getInflightBundleStatuses",
      "getInflightBundleStatuses",
      [bundleIds],
      timeoutMs,
    );
    return result ? [result.context, result.value ?? []] : [undefined, []];
  }

  async getBundleStatuses(
    bundleIds: string[],
    timeoutMs: number,
  ): Promise<[JitoStatusContext | undefined, JitoBundleStatus[]]> {
    validateBundleIds(bundleIds, "getBundleStatuses");
    const result = await this.post<{ context?: JitoStatusContext; value: WireBundleStatus[] } | undefined>(
      "/api/v1/getBundleStatuses",
      "getBundleStatuses",
      [bundleIds],
      timeoutMs,
    );
    if (!result) {
      return [undefined, []];
    }
    return [result.context, result.value.map((item) => ({
      bundle_id: item.bundle_id,
      transactions: item.transactions ?? [],
      slot: item.slot,
      confirmation_status: item.confirmation_status ?? item.confirmationStatus ?? "",
      err: item.err,
    }))];
  }

  private async post<T>(
    path: string,
    method: string,
    params: unknown,
    timeoutMs: number,
    apiToken?: string,
  ): Promise<T> {
    const response = await this.rawPost<T>(path, method, params, timeoutMs, apiToken);
    return unwrapRpc(response.data, method);
  }

  private async rawPost<T>(
    path: string,
    method: string,
    params: unknown,
    timeoutMs: number,
    apiToken?: string,
  ) {
    const response = await this.client.post<RpcEnvelope<T>>(
      `https://${this.host}:443${path}`,
      { jsonrpc: "2.0", id: 1, method, params },
      { timeout: timeoutMs, headers: jitoAuthHeaders(apiToken) },
    );
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`Jito request returned error status: ${response.status}`);
    }
    return response;
  }
}

export class ProxyEndpointPair {
  constructor(
    readonly proxy: string,
    readonly endpoint: string,
    private readonly client: AxiosInstance,
  ) {}

  sendBase64Bundle(encodedTransactions: string[], timeoutMs: number): Promise<string> {
    return JitoClient.withClient(this.endpoint, this.client).sendBase64Bundle(
      encodedTransactions,
      timeoutMs,
    );
  }
}

export class JitoProxyEndpointPool {
  private readonly pairsList: ProxyEndpointPair[];
  private cursor = 0;

  constructor(proxies: string[], endpoints: string[]) {
    const cleanEndpoints = endpoints.map((item) => item.trim()).filter(Boolean);
    if (cleanEndpoints.length === 0) {
      throw new Error("at least one Jito endpoint is required");
    }
    this.pairsList = [];
    for (const proxy of proxies.length === 0 ? ["localhost"] : proxies) {
      for (const endpoint of cleanEndpoints) {
        this.pairsList.push(new ProxyEndpointPair(
          proxy,
          endpoint,
          proxy === "localhost" ? defaultHttpClient() : buildHttpClient(proxy),
        ));
      }
    }
    if (this.pairsList.length === 0) {
      throw new Error("failed to create Jito proxy-endpoint pairs");
    }
  }

  getNextPair(): ProxyEndpointPair {
    const pair = this.pairsList[this.cursor % this.pairsList.length];
    this.cursor += 1;
    return pair;
  }

  pairs(): ProxyEndpointPair[] {
    return this.pairsList;
  }
}

export function getRandomJitoTipAccount(): PublicKey {
  return new PublicKey(JITO_TIP_ACCOUNTS[randomInt(0, JITO_TIP_ACCOUNTS.length)]);
}

export function serializeVersionedTransactionBase64(transaction: VersionedTransaction): string {
  return Buffer.from(transaction.serialize()).toString("base64");
}

export function serializeLegacyTransactionBase64(transaction: Transaction): string {
  return Buffer.from(transaction.serialize({
    requireAllSignatures: false,
    verifySignatures: false,
  })).toString("base64");
}

function defaultHttpClient(): AxiosInstance {
  if (!sharedClient) {
    sharedClient = buildHttpClient();
  }
  return sharedClient;
}

function buildHttpClient(proxy?: string): AxiosInstance {
  return axios.create({
    timeout: JITO_HTTP_TIMEOUT_MS,
    validateStatus: () => true,
    proxy: false,
    httpAgent: proxy
      ? new HttpProxyAgent(proxy)
      : new HttpAgent({ keepAlive: true, maxFreeSockets: JITO_HTTP_POOL_MAX_IDLE_PER_HOST }),
    httpsAgent: proxy
      ? new HttpsProxyAgent(proxy)
      : new HttpsAgent({
          keepAlive: true,
          maxFreeSockets: JITO_HTTP_POOL_MAX_IDLE_PER_HOST,
          timeout: JITO_HTTP_CONNECT_TIMEOUT_MS,
          rejectUnauthorized: false,
        }),
  });
}

function sanitizeEndpoint(endpoint: string): string {
  const clean = endpoint.trim();
  if (!clean) {
    throw new Error("jito endpoint must not be empty");
  }
  return clean;
}

function validateBundleIds(bundleIds: string[], methodName: string): void {
  if (bundleIds.length === 0) {
    throw new Error("bundle_ids cannot be empty");
  }
  if (bundleIds.length > 5) {
    throw new Error(`Jito ${methodName} supports up to 5 bundle_ids`);
  }
}

function jitoAuthHeaders(apiToken?: string): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (apiToken !== undefined) {
    if (!apiToken) {
      throw new Error("invalid jito apiToken header value");
    }
    headers["x-jito-auth"] = apiToken;
  }
  return headers;
}

function unwrapRpc<T>(payload: RpcEnvelope<T>, method: string): T {
  if (payload.result !== undefined) {
    return payload.result;
  }
  if (payload.error !== undefined) {
    throw new Error(`Jito RPC error for ${method}: ${JSON.stringify(payload.error)}`);
  }
  throw new Error(`Jito RPC response missing both result and error for ${method}`);
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
