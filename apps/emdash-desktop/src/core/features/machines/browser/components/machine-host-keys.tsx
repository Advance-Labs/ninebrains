import { SettingsRow } from '@emdash/ui/react/patterns';
import { Button, toast } from '@emdash/ui/react/primitives';
import { useQuery } from '@tanstack/react-query';
import { getMachinesStore } from '@core/features/machines/contributions/app-stores';
import { useOpenModal } from '@core/manifests/browser/modal-api';
import { BRAND_NAME } from '@core/primitives/app-identity/api/app-identity';
import type { ConnectionState, SshConfig, SshHostKeyEntry } from '@core/primitives/ssh/api';

/** Trusted SSH keys of a machine and its jump hosts, with a deliberate way to drop one. */
export function MachineHostKeysRow({
  machine,
  state,
}: {
  machine: SshConfig;
  state: ConnectionState;
}) {
  const openConfirm = useOpenModal('confirmActionModal');
  const { data, error, refetch } = useQuery({
    // The connection state is part of the key: a first connection is what records one.
    queryKey: [
      'machine-host-keys',
      machine.id,
      machine.host,
      machine.port,
      machine.proxyJump,
      machine.sshConfigAlias,
      state,
    ],
    queryFn: () => getMachinesStore().getHostKeys(machine.id),
    placeholderData: (previous) => previous,
  });

  const removeKey = async (entry: SshHostKeyEntry) => {
    const outcome = await openConfirm({
      title: 'Remove trusted SSH key',
      description: `${BRAND_NAME} will trust whatever key ${entry.host}:${entry.port} presents on the next connection. Do this only if you know why the key changed, for example because the machine was reinstalled.`,
      confirmLabel: 'Remove key',
      variant: 'destructive',
    });
    if (!outcome.success) return;
    try {
      await getMachinesStore().forgetHostKey({
        role: entry.role,
        host: entry.host,
        port: entry.port,
      });
      await refetch();
    } catch (cause) {
      toast.error('Could not remove the SSH key', {
        description: cause instanceof Error ? cause.message : String(cause),
      });
    }
  };

  return (
    <div className="flex flex-col gap-3">
      {error ? (
        <SettingsRow
          label="SSH host key"
          description={<span className="text-destructive">{error.message}</span>}
          control={null}
        />
      ) : null}
      {data?.map((entry) => (
        <SettingsRow
          key={`${entry.role}:${entry.host}:${entry.port}`}
          label={entry.role === 'jump' ? `Jump host key (${entry.host})` : 'SSH host key'}
          description={<HostKeyDescription entry={entry} />}
          control={
            entry.trusted ? (
              <Button
                type="button"
                variant="secondary"
                size="xs"
                onClick={() => void removeKey(entry)}
              >
                Remove key
              </Button>
            ) : null
          }
        />
      ))}
    </div>
  );
}

function HostKeyDescription({ entry }: { entry: SshHostKeyEntry }) {
  if (entry.trusted) {
    return (
      <span className="font-mono text-xs break-all">
        {entry.trusted.algorithm} {entry.trusted.fingerprint}
      </span>
    );
  }
  return entry.trustedByOpenSsh
    ? 'Checked against your own OpenSSH known_hosts file.'
    : 'Recorded on the first successful connection, then checked every time.';
}
