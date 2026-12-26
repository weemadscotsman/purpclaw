import { describe, expect, it } from 'vitest';
import { DriverRegistry } from '../src/router/registry.js';
import { ControlRouter } from '../src/router/control-router.js';
import { MockDriver } from '../src/testing/mock-driver.js';
import { op } from './helpers.js';

const m = (id:string) => ({ application:'demo', driverId:id, capabilities:[{id:'project.build',actions:['run'],mutating:true}] });

describe('provider independence', () => {
  it('transport does not change because the LLM provider changed', async () => {
    const r = new DriverRegistry();
    r.register(new MockDriver('native','demo','NATIVE_CLI',0,m('native')));
    r.register(new MockDriver('mcp','demo','MCP',0,m('mcp')));
    const router = new ControlRouter(r);

    const a = await router.execute(op({id:'a',metadata:{goalId:'g',workflowId:'w',nodeId:'IMPLEMENTATION',forgeIteration:1,soulId:'engineer',providerId:'claude'}}));
    const b = await router.execute(op({id:'b',metadata:{goalId:'g',workflowId:'w',nodeId:'IMPLEMENTATION',forgeIteration:2,soulId:'engineer',providerId:'gpt'}}));

    expect(a.driver.id).toBe('native');
    expect(b.driver.id).toBe('native');
  });
});
