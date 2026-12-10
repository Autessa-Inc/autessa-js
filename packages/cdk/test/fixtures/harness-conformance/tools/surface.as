response.setResponse(JSON.stringify({ tools: typeof tools.invoke, intl: typeof Intl, wasm: typeof WebAssembly, proc: typeof process, req: typeof require, timer: typeof setTimeout }));
