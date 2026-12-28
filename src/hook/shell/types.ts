// Shell-neutral form of a parsed command. Both the bash and the PowerShell
// adapters produce it; the analyzer reads only this.

export type Shell = "bash" | "powershell";

/** A word as the shell sees it after quote removal, or "dynamic" when its value is only known at run time. */
export type Word = { kind: "literal"; value: string } | { kind: "dynamic"; text: string };

export interface Assign {
  name: string;
  value: Word;
}

export interface Redirect {
  op: string;
  target?: Word;
  /** Heredoc or here-string contents. */
  body?: Word;
}

export interface SimpleCommand {
  words: Word[];
  assigns: Assign[];
  redirects: Redirect[];
  /** PowerShell `&` or `.` invocation operator. */
  invocation?: "&" | ".";
  /** PowerShell pipeline element that is an expression, not a command. */
  expression?: boolean;
}

export interface ShellScript {
  /** Every pipeline in the script, nested ones included; a pipeline lists its commands left to right. */
  pipelines: SimpleCommand[][];
  /** Reasons the script could not be fully read. Any concern means the hook asks. */
  concerns: string[];
}

export const literal = (value: string): Word => ({ kind: "literal", value });
export const dynamic = (text: string): Word => ({ kind: "dynamic", text });
