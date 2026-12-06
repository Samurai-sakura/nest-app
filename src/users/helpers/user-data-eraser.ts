export type EraseResult =
  | { status: "succeeded" }
  | { status: "retryable_failure" | "permanent_failure"; code: string };

export interface UserDataEraser {
  readonly name: string;
  eraseUserData(userId: string, deletionJobId: string): Promise<EraseResult>;
}

export const ERASE_SUCCEEDED: EraseResult = { status: "succeeded" };
