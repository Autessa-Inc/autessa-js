const before = new Date().toISOString();
waitUtils.sleep(1000);
response.setResponse(JSON.stringify({ before: before.slice(0, 16), year: new Date().getUTCFullYear(), keys: variables.has('AUTESSA_COMPANY_ID'), missing: variables.get('nope') }));
