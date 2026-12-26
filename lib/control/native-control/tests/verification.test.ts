import { describe, expect, it } from 'vitest';
import { DriverRegistry } from '../src/router/registry.js';
import { ControlRouter } from '../src/router/control-router.js';
import { MockDriver } from '../src/testing/mock-driver.js';
import { op } from './helpers.js';

const manifest = { application:'demo', driverId:'cli', capabilities:[{id:'project.build',actions:['run'],mutating:true}] };

describe('verification fraud', () => {
  it('rejects successful execution when behavioural verification fails', async () => {
    const r = new DriverRegistry();
    r.register(new MockDriver('cli','demo','NATIVE_CLI',0,manifest,'HEALTHY',undefined,async () => ({
      passed:false, checks:[{name:'artifact-exists',passed:false,detail:'missing'}]
    })));
    await expect(new ControlRouter(r).execute(op())).rejects.toMatchObject({kind:'VERIFICATION_FAILURE'});
  });
});
