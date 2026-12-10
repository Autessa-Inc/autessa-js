const answer = JSON.parse(llm.invoke('Answer in one word.', variables.get('question')));
const agent = JSON.parse(agents.invoke('{{ref:Helper}}', 'hello'));
response.setResponse(JSON.stringify({ llm: answer.content, agent: agent.content, ok: answer.success }));
