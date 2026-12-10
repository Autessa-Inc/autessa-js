const r = JSON.parse(tools.invokeById(variables.get('id'), '{}'));
response.setResponse(JSON.stringify(r));
