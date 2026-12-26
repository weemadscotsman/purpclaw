import { describe, expect, it } from 'vitest';
import { DriverRegistry } from '../src/router/registry.js';
import { ControlRouter } from '../src/router/control-router.js';
import { MockDriver } from '../src/testing/mock-driver.js';
import { ControlError } from '../src/sdk/errors.js';
import { op } from './helpers.js';

const m = (id:string) => ({ application:'demo', driverId:id, capabilities:[{id:'project.build',actions:['run'],mutating:true}] });

describe('chaos survival', () => {
  it('survives a native crash and completes through the next native surface', async () => {
    const events:string[] = [];
    const r = new DriverRegistry();
    r.register(new MockDriver('cli','demo','NATIVE_CLI',0,m('cli'),'HEALTHY',async req => {
      throw new ControlError('PROCESS_CRASH','boom',req.id,'cli');
    }));
    r.register(new MockDriver('api','demo','NATIVE_API',0,m('api')));
    r.register(new MockDriver('mcp','demo','MCP',0,m('mcp')));

    const result = await new ControlRouter(r).execute(op({id:'chaos-op'}), {
      emit: e => { events.push(e.type); }
    });

    expect(result.driver.id).toBe('api');
    expect(result.result.operationId).toBe('chaos-op');
    expect(events).toContain('control_driver_fallback');
  });
});
