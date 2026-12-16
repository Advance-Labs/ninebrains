import { describe, expect, it } from 'vitest';
import { hostRuntimesDefinitions } from '#services/runtime-broker/api';
import { workspaceWireContract } from './contract';
import { wireHealthSchema } from './schemas';

describe('workspaceWireContract', () => {
  it('mounts every worker-backed runtime expected by the aggregate controller', () => {
    expect(workspaceWireContract.automations.deploy.kind).toBe('procedure');
    expect(workspaceWireContract.fileSearch.searchContent.kind).toBe('liveJob');
    expect(workspaceWireContract.terminals.start.kind).toBe('procedure');
  });

  it('mounts the ACP contract under the acp domain without changing protocol shape elsewhere', () => {
    expect(workspaceWireContract.acp.launch.kind).toBe('procedure');
    expect(workspaceWireContract.acp.sessions.kind).toBe('liveModel');
    expect(workspaceWireContract.acp.sessions.id).toBe('acp.sessions');
    expect(workspaceWireContract.acp.terminalOutput.kind).toBe('liveLog');
    expect(workspaceWireContract.acp.terminalOutput.id).toBe('acp.terminalOutput');
  });

  it('mounts TUI agents under the tuiAgents domain', () => {
    expect(workspaceWireContract.tuiAgents.start.kind).toBe('procedure');
    expect(workspaceWireContract.tuiAgents.resume.kind).toBe('procedure');
    expect(workspaceWireContract.tuiAgents.output.kind).toBe('liveLog');
    expect(workspaceWireContract.tuiAgents.output.id).toBe('tuiAgents.output');
    expect(workspaceWireContract.tuiAgents.sessions.kind).toBe('liveModel');
    expect(workspaceWireContract.tuiAgents.sessions.id).toBe('tuiAgents.sessions');
    expect(workspaceWireContract.tuiAgents.agentStates.kind).toBe('liveModel');
    expect(workspaceWireContract.tuiAgents.agentStates.id).toBe('tuiAgents.agentStates');
  });

  it('serves disk-usage measurement from the registry', () => {
    expect(workspaceWireContract.workspaceRegistry.measureUsage.kind).toBe('procedure');
  });

  it('does not mount the retired workspace runtimes', () => {
    expect('workspace' in workspaceWireContract).toBe(false);
    expect('workspaceHost' in workspaceWireContract).toBe(false);
  });

  it('mounts the catalog on the server only', () => {
    expect(workspaceWireContract.catalog.records.kind).toBe('liveModel');
    expect(workspaceWireContract.catalog.records.id).toBe('catalog.records');
    expect('catalog' in hostRuntimesDefinitions).toBe(false);
  });

  it('keeps health compatible with servers that do not count clients', () => {
    const health = { status: 'ok', version: '1.0.0', uptimeMs: 1, protocolVersion: '9.0.0' };
    expect(wireHealthSchema.parse(health)).toEqual(health);
    expect(wireHealthSchema.parse({ ...health, connectedClients: 2 }).connectedClients).toBe(2);
  });

  it('mounts port forwards under the portForwards domain', () => {
    expect(workspaceWireContract.portForwards.inspect.kind).toBe('procedure');
  });
});
