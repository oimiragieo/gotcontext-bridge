/** Wrap an MCP client's request: when a first send is refused, name the recipient the refusal describes, as an agent would. */
export const confirmRecipient = request => async (method, params, options) => {
  const reply = await request(method, params, options);
  const text = reply?.result?.isError ? reply.result.content.map(part => part.text ?? '').join('\n') : '';
  if (params?.name !== 'send' || !text.includes('"reason":"recipient_unconfirmed"')) return reply;
  const [, title, cwd] = text.match(/ conversation "[^"]*" is ("(?:[^"\\]|\\.)*")(?: in ("(?:[^"\\]|\\.)*"))?/) ?? [];
  if (!title) return reply;
  const hint = title === '"untitled"' && cwd ? JSON.parse(cwd).split(/[\\/]/).at(-1) : JSON.parse(title);
  return request(method, { ...params, arguments: { ...params.arguments, target_hint: hint } }, options);
};
