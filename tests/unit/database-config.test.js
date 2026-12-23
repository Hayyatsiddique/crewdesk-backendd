import test from 'node:test';
import assert from 'node:assert/strict';
import {databaseConfig} from '../../scripts/database.js';
import {loadConfig} from '../../server/src/config/env.js';

test('index config needs only a database URI and never returns unrelated credentials',()=>{
  assert.deepEqual(databaseConfig({MONGODB_URI:' mongodb://localhost/test ',AUTH_SECRET:'private'}),{mongoUri:'mongodb://localhost/test'});
  assert.throws(()=>databaseConfig({MONGODB_URI:' '}),/MONGODB_URI/);
});
test('runtime still rejects missing or weak auth secrets',()=>{
  for(const secret of [undefined,'short'])assert.throws(()=>loadConfig({MONGODB_URI:'mongodb://localhost/test',AUTH_SECRET:secret}),/AUTH_SECRET/);
});
