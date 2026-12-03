type FailureStage = "refused" | "indeterminate" | "post-conditions";

const EXIT_CODES: Readonly<Record<FailureStage, number>> = {
  refused: 2,
  indeterminate: 3,
  "post-conditions": 4,
};

export class ProductionDeployError extends Error {
  readonly stage: FailureStage;
  readonly exitCode: number;
  readonly detail: string | undefined;

  constructor(stage: FailureStage, message: string, detail?: string) {
    super(message);
    this.name = "ProductionDeployError";
    this.stage = stage;
    this.exitCode = EXIT_CODES[stage];
    this.detail = detail;
  }
}

export function refuse(message: string, detail?: string): never {
  throw new ProductionDeployError("refused", message, detail);
}
