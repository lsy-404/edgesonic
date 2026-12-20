// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

export const DEPLOY_STEPS = [
  "preflight",
  "d1",
  "r2",
  "schema",
  "download",
  "rebuild",
  "assets",
  "worker",
  "deploy",
  "secrets",
  "cron",
  "admin",
  "health",
] as const;

export type DeployStep = (typeof DEPLOY_STEPS)[number];

export class DeployError extends Error {
  constructor(public readonly step: DeployStep, message: string) {
    super(message);
    this.name = "DeployError";
  }
}

export interface DeployCredentials {
  accountId: string;
  apiToken: string;
  r2AccessKeyId: string;
  r2SecretAccessKey: string;
}

/**
 * What a deployment does about the Sandbox transcoding container:
 * "keep" mirrors whatever the live Worker declares, "deploy" declares it, and
 * "off" leaves it out. The image itself can only be published by wrangler from
 * a machine with Docker, so "deploy" needs one to already exist for the class.
 */
export type ContainerMode = "keep" | "deploy" | "off";
export type SsoMode = "disabled" | "optional" | "required";

export interface DeployTarget {
  mode: "fresh" | "overwrite";
  workerName: string;
  dbName: string;
  bucketName: string;
  domain: string;
  releaseTag: string;
  resetAdmin: boolean;
  fullRebuild: boolean;
  containerMode: ContainerMode;
  adminUsername?: string;
  adminPassword?: string;
  ssoMode: SsoMode;
  ssoIssuer: string;
  ssoClientId: string;
  ssoClientSecret: string;
  ssoProviderName: string;
}

export interface DeployResult {
  accountId: string;
  url: string;
  adminUsername?: string;
  adminPassword?: string;
  version: string;
}

export type StepStatus = "pending" | "running" | "success" | "failed";

export interface StepState {
  step: DeployStep;
  status: StepStatus;
  detail?: string;
  /** 0–1, only set by steps that move a known number of bytes. */
  progress?: number;
}
