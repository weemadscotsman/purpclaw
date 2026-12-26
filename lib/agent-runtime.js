'use strict';
const { EventEmitter } = require('events');

class AgentRuntime extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = options;
    this.factories = new Map();
    this.instances = new Map();
    this.subscriptions = new Map(); // topic -> Set of agentTypes
    this.queue = [];
    this.running = false;
    this.processing = false;
  }

  register(agentType, factory) {
    this.factories.set(agentType, factory);
    return this;
  }

  subscribe(agentType, topic) {
    if (!this.subscriptions.has(topic)) {
      this.subscriptions.set(topic, new Set());
    }
    this.subscriptions.get(topic).add(agentType);
    return this;
  }

  async send(target, message) {
    const msg = {
      type: message.type || 'direct',
      source: message.source || 'system',
      target,
      content: message.content,
      metadata: message.metadata || {},
      timestamp: new Date().toISOString()
    };
    
    this.emit('message.queued', msg);
    this.queue.push(msg);
    if (this.running) {
      await this.processQueue();
    }
  }

  async publish(topic, message) {
    const subscribers = this.subscriptions.get(topic);
    if (!subscribers) return;
    
    for (const agentType of subscribers) {
      await this.send(agentType, {
        ...message,
        type: message.type || 'publish',
        metadata: { ...message.metadata, topic }
      });
    }
  }

  async start() {
    this.running = true;
    await this.processQueue();
  }

  async stop() {
    this.running = false;
  }

  async processQueue() {
    if (this.processing) return;
    this.processing = true;
    
    try {
      while (this.running && this.queue.length > 0) {
        const message = this.queue.shift();
        this.emit('message.routing', message);
        
        // Target format can be agentType or agentType:instanceId
        const [agentType, instanceId] = message.target.split(':');
        const instKey = instanceId ? `${agentType}:${instanceId}` : agentType;
        
        let instance = this.instances.get(instKey);
        if (!instance) {
          const factory = this.factories.get(agentType);
          if (factory) {
            instance = await factory(agentType, instanceId || 'default', this);
            this.instances.set(instKey, instance);
            this.emit('agent.created', { agentType, instanceId: instanceId || 'default' });
          }
        }
        
        if (instance && typeof instance.receive === 'function') {
          try {
            await instance.receive(message);
            this.emit('message.delivered', message);
          } catch (err) {
            this.emit('message.error', { message, error: err.message });
          }
        } else {
          this.emit('message.undelivered', message);
        }
      }
    } finally {
      this.processing = false;
    }
  }
}

function createRuntime(options) {
  return new AgentRuntime(options);
}

module.exports = { createRuntime, AgentRuntime };
