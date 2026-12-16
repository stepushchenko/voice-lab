/** One call to the key's LlmBudget object (llm.js). An answer that is not ok is a failure, not data. */
export async function meter(env, keyId, op, args = {}) {
  const stub = env.LLM_BUDGET.get(env.LLM_BUDGET.idFromName(keyId));
  const r = await stub.fetch("https://budget/", {
    method: "POST",
    body: JSON.stringify({ op, ...args }),
  });
  if (!r.ok) throw new Error(`meter ${op} answered ${r.status}`);
  return r.json();
}
