import { describe, expect, it } from 'vitest';
import { DriverRegistry } from '../src/router/registry.js';
import { ControlRouter } from '../src/router/control-router.js';
import { MockDriver } from '../src/testing/mock-driver.js';
import { ControlError } from '../src/sdk/errors.js';
import { op } from './helpers.js';

const manifest = (id:string) => ({ application:'demo', driverId:id, capabilities:[{id:'project.build', actions:['run'], mutating:true}] });

describe('control router', () => {
  it('prefers native CLI over MCP even when MCP has silly priority', async () => {
    const r = new DriverRegistry();
    r.register(new MockDriver('mcp','demo','MCP',999,manifest('mcp')));
    r.register(new MockDriver('cli','demo','NATIVE_CLI',0,manifest('cli')));
    expect((await new ControlRouter(r).execute(op())).driver.id).toBe('cli');
  });

  it('uses MCP when it is the only healthy capable surface', async () => {
    const r = new DriverRegistry();
    r.register(new MockDriver('cli','demo','NATIVE_CLI',0,manifest('cli'),'BROKEN'));
    r.register(new MockDriver('mcp','demo','MCP',0,manifest('mcp')));
    expect((await new ControlRouter(r).execute(op())).driver.id).toBe('mcp');
  });

  it('falls back from native transport failure to another native surface before MCP', async () => {
    const r = new DriverRegistry();
    r.register(new MockDriver('cli','demo','NATIVE_CLI',0,manifest('cli'),'HEALTHY',async req => {
      throw new ControlError('TRANSPORT_FAILURE','dead pipe',req.id,'cli');
    }));
    r.register(new MockDriver('api','demo','NATIVE_API',0,manifest('api')));
    r.register(new MockDriver('mcp','demo','MCP',0,manifest('mcp')));
    expect((await new ControlRouter(r).execute(op({id:'stable'}))).driver.id).toBe('api');
  });

  it('does not blindly fallback on invalid arguments', async () => {
    const r = new DriverRegistry();
    r.register(new MockDriver('cli','demo','NATIVE_CLI',0,manifest('cli'),'HEALTHY',async req => {
      throw new ControlError('INVALID_ARGUMENT','bad args',req.id,'cli');
    }));
    r.register(new MockDriver('mcp','demo','MCP',0,manifest('mcp')));
    await expect(new ControlRouter(r).execute(op())).rejects.toMatchObject({kind:'INVALID_ARGUMENT'});
  });
});
