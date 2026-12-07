interface Env {
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
  // Workers AI binding (bge-m3 embeddings). `wrangler types` also declares it in
  // worker-configuration.d.ts; keeping it here documents the dependency.
  AI: Ai;
}

declare module "*?raw" {
  const content: string;
  export default content;
}
