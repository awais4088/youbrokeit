/** How a step finds something on the page. A plain string means "what a person would call it". */
export type TargetObject = {
  role?: string;
  name?: string;
  label?: string;
  placeholder?: string;
  text?: string;
  testid?: string;
  /** 1-based position, for when several things match. */
  nth?: number;
};
export type Target = string | TargetObject;

export type Step =
  | { open: string }
  | { click: Target; confirm?: boolean }
  | { fill: Target; with: string }
  | { select: Target; option: string }
  | { press: string }
  | { see: Target; value?: string }
  | { 'not-see': Target }
  | { at: string };

export type Check = {
  /** File name without .json. */
  name: string;
  /** The plain sentence the user cares about. */
  must: string;
  /** Run without the shared login. */
  loggedOut?: boolean;
  steps: Step[];
};

export type Config = {
  url: string;
  login?: Step[];
  /** How long the patient second attempt waits for a step. The first attempt waits a third of this. */
  stepTimeoutMs: number;
};

export type Failure = {
  /** The step that failed, in words. */
  step: string;
  stepNumber: number;
  problem: string;
  pageUrl: string;
  /** Alerts the page was showing. */
  messages: string[];
  pageErrors: string[];
  serverErrors: string[];
  screenshot?: string;
  snapshot?: string;
};

export type Status = 'passed' | 'failed' | 'not checked' | 'needs approval';

export type CheckResult = {
  name: string;
  must: string;
  status: Status;
  ms: number;
  retried: boolean;
  /** Problems the page reported although the check passed. */
  errors?: string[];
  /** Why this check may prove less than it seems to. */
  advice?: string;
  /** Why it was not checked or needs approval. */
  note?: string;
  failure?: Failure;
};

export type Report = {
  status: Status;
  ms: number;
  results: CheckResult[];
  note?: string;
};
