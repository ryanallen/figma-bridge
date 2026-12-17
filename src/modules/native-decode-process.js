import { nativePayload } from './native-payload.js';

process.once('message', input => {
  let response;
  try { response = { payload: nativePayload(input) }; }
  catch (error) { response = { error: error.message }; }
  process.send(response, () => process.disconnect());
});
