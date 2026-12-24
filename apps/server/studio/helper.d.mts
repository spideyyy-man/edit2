/** The environment that keeps HyperFrames offline and limited to `dir`; call done() when it has ended. */
export function confined(cli: string, dir: string): { env: Record<string, string>; done(): void };
