/**
 * Ninebrains: Machines → a host → Devices (software factory V-02). Shown only with FACTORY_ENABLED.
 * Nothing here is trusted by main: every change asks for presence there.
 */
import { Pill, type PillVariant } from '@emdash/ui/react/components';
import { SettingsRow, SettingsSection } from '@emdash/ui/react/patterns';
import {
  Alert,
  Button,
  Field,
  Input,
  RelativeTime,
  Spinner,
  toast,
} from '@emdash/ui/react/primitives';
import { useQuery } from '@tanstack/react-query';
import { CopyIcon } from 'lucide-react';
import { useState } from 'react';
import {
  getFactoryHostClient,
  type FactoryHostClient,
} from '@core/features/machines/api/browser/factory-host-client';
import type {
  FactoryDeviceView,
  FactoryHostError,
  FactoryHostOverview,
} from '@core/features/machines/api/factory-host';
import { useOpenModal } from '@core/manifests/browser/modal-api';
import { BRAND_NAME } from '@core/primitives/app-identity/api/app-identity';
import { copyTextToClipboard } from '@core/primitives/desktop-host/browser/host-client';
import { PairPhone } from './pair-phone';

const REFRESH_MS = 5_000;
/** Workspace server releases up to this one were made before the factory. */
export const LAST_VERSION_WITHOUT_FACTORY = '0.1.5';
/** Publishes the gateway where the image starts it (`GATEWAY_LISTEN` in `host.env`). */
export const SERVE_COMMAND = 'sudo tailscale serve --bg --https=443 http://127.0.0.1:844';
/** In full: sudo resets PATH to its `secure_path`, which does not have it. */
const HOST_SERVER = '/opt/ninebrains/versions/current/bin/emdash-workspace-server';

type Act = (
  title: string,
  run: (
    client: FactoryHostClient
  ) => Promise<{ success: true } | { success: false; error: FactoryHostError }>
) => Promise<boolean>;

export interface DevicesPanelProps {
  machineId: string;
  /** For the machine that holds the connection, when it is not this one. */
  machineName(id: string): string | undefined;
  /** The workspace server's version, when known. */
  hostVersion?: string;
}

export function DevicesPanel({ machineId, machineName, hostVersion }: DevicesPanelProps) {
  const { data, error, refetch } = useQuery({
    queryKey: ['factory-host'],
    queryFn: async () => {
      const overview = await (await getFactoryHostClient()).overview({});
      if (!overview.success) throw new Error(overview.error.message);
      return overview.data;
    },
    refetchInterval: REFRESH_MS,
    retry: false,
  });
  const openConfirm = useOpenModal('confirmActionModal');

  const act: Act = async (title, run) => {
    try {
      const result = await run(await getFactoryHostClient());
      if (!result.success) toast.error(title, { description: result.error.message });
      return result.success;
    } catch (cause) {
      toast.error(title, { description: cause instanceof Error ? cause.message : String(cause) });
      return false;
    } finally {
      await refetch();
    }
  };

  const detach = async () => {
    const outcome = await openConfirm({
      title: 'Detach host',
      description:
        'This desktop leaves the factory host and forgets the phones it trusts. The phones stay active on the host: revoke them first if you do not want that.',
      confirmLabel: 'Detach host',
      variant: 'destructive',
    });
    if (outcome.success) await act('Could not detach the host', (client) => client.detach({}));
  };
  const revoke = async (device: FactoryDeviceView) => {
    const outcome = await openConfirm({
      title: `Revoke ${device.label || 'this device'}`,
      description: 'It loses access to the factory at once. To use it again, pair it again.',
      confirmLabel: 'Revoke',
      variant: 'destructive',
    });
    if (outcome.success)
      await act('Could not revoke the device', (client) => client.revokeDevice({ id: device.id }));
  };

  if (!data) {
    return error ? (
      <Alert.Root status="destructive">
        <Alert.Title>Could not read the factory host</Alert.Title>
        <Alert.Description>{error.message}</Alert.Description>
      </Alert.Root>
    ) : (
      <Spinner size="sm" />
    );
  }

  const { attachment } = data;
  if (attachment && attachment.machineId !== machineId) {
    const name = machineName(attachment.machineId) ?? 'A machine you deleted';
    return (
      <SettingsSection title="Factory host">
        <SettingsRow
          label={`${name} is the factory host`}
          description={`${BRAND_NAME} uses one factory host at a time. Detach it to use this machine.`}
          controlClassName="w-auto!"
          control={<DetachButton onClick={detach} />}
        />
      </SettingsSection>
    );
  }

  const connected = data.connection === 'connected';
  return (
    <>
      {!connected && hostVersion && isBeforeFactory(hostVersion) ? (
        <Alert.Root status="warning">
          <Alert.Title>This host does not support the factory</Alert.Title>
          <Alert.Description>
            Its workspace server is {hostVersion}. Update it under System first.
          </Alert.Description>
        </Alert.Root>
      ) : null}
      <SettingsSection title="Factory host">
        <GatewayField
          key={attachment?.gatewayUrl}
          saved={attachment?.gatewayUrl ?? ''}
          onSave={(gatewayUrl) =>
            act('Could not save the gateway address', (client) =>
              client.setGateway({ machineId, gatewayUrl })
            )
          }
        />
        {attachment ? (
          <GatewayStatus
            overview={data}
            onRetry={() => act('Could not reconnect', (client) => client.setGateway(attachment))}
          />
        ) : null}
        {attachment ? (
          <SettingsRow
            label="Detach host"
            description="Stop using this machine as the factory host."
            controlClassName="w-auto!"
            control={<DetachButton onClick={detach} />}
          />
        ) : null}
      </SettingsSection>
      {attachment ? (
        <SettingsSection title="Devices">
          <PairPhone enabled={connected} onPaired={() => void refetch()} />
          {data.push && data.push.consecutiveFailures > 0 ? (
            <Alert.Root status="warning">
              <Alert.Title>Notifications are failing</Alert.Title>
              <Alert.Description>
                The host could not deliver the last {data.push.consecutiveFailures} in a row.
              </Alert.Description>
            </Alert.Root>
          ) : null}
          {data.devices.map((device) => (
            <DeviceRow key={device.id} device={device} onRevoke={() => revoke(device)} />
          ))}
        </SettingsSection>
      ) : null}
    </>
  );
}

const isBeforeFactory = (version: string) =>
  version.localeCompare(LAST_VERSION_WITHOUT_FACTORY, undefined, { numeric: true }) <= 0;

function DetachButton({ onClick }: { onClick(): Promise<void> }) {
  return (
    <Button type="button" variant="secondary" size="xs" onClick={() => void onClick()}>
      Detach host
    </Button>
  );
}

function GatewayField({
  saved,
  onSave,
}: {
  saved: string;
  onSave(gatewayUrl: string): Promise<boolean>;
}) {
  const [value, setValue] = useState(saved);
  const [saving, setSaving] = useState(false);
  const next = value.trim().replace(/\/+$/, '');
  return (
    <form
      onSubmit={async (event) => {
        event.preventDefault();
        setSaving(true);
        await onSave(next);
        setSaving(false);
      }}
    >
      <Field.Root>
        <Field.Label htmlFor="factory-gateway">Gateway address</Field.Label>
        <Field.Description>
          The host&apos;s address on your tailnet.{' '}
          {saved ? 'A new address means pairing every phone again.' : null}
        </Field.Description>
        <div className="flex gap-2">
          <Input
            id="factory-gateway"
            className="min-w-0 flex-1"
            placeholder="https://<host>.<tailnet>.ts.net"
            spellCheck={false}
            autoComplete="off"
            value={value}
            disabled={saving}
            onChange={(event) => setValue(event.target.value)}
          />
          <Button
            type="submit"
            variant="secondary"
            disabled={saving || next === '' || next === saved}
          >
            Save
          </Button>
        </div>
      </Field.Root>
    </form>
  );
}

const STATUS: Record<
  FactoryHostOverview['connection'],
  { label: string; variant: PillVariant; description: string }
> = {
  connected: { label: 'Connected', variant: 'success', description: '' },
  connecting: { label: 'Connecting', variant: 'neutral', description: 'Waiting for the gateway.' },
  unreachable: {
    label: 'Gateway off',
    variant: 'warning',
    description:
      'The gateway does not answer. Check that Tailscale is connected on this computer, then turn the gateway on by running this on the host.',
  },
  refused: {
    label: 'Not authorized',
    variant: 'warning',
    description: 'The host does not know this desktop. Run this on the host as admin.',
  },
  version_mismatch: {
    label: 'Factory off',
    variant: 'error',
    description: 'Host and desktop versions do not match. Update the older one, then try again.',
  },
};

function GatewayStatus({
  overview,
  onRetry,
}: {
  overview: FactoryHostOverview;
  onRetry(): Promise<boolean>;
}) {
  const { connection, desktopKey, host } = overview;
  const { label, variant, description } = STATUS[connection];
  const versions = host
    ? [host.version && `Host ${host.version}`, `factory API ${host.apiVersion}`]
        .filter(Boolean)
        .join(', ')
    : null;
  const command =
    connection === 'unreachable'
      ? SERVE_COMMAND
      : connection === 'refused'
        ? `sudo ${HOST_SERVER} authorize-desktop ${desktopKey}`
        : null;
  return (
    <div className="flex flex-col gap-3">
      <SettingsRow
        label="Status"
        description={versions}
        controlClassName="w-auto!"
        control={
          <Pill variant={variant} dot pulsing={connection === 'connecting'}>
            {label}
          </Pill>
        }
      />
      {description ? <p className="text-sm text-foreground-muted">{description}</p> : null}
      {command ? <CopyLine label="Command to run on the host" text={command} /> : null}
      {connection === 'unreachable' ? (
        <p className="text-sm text-foreground-muted">
          If the host listens on a socket, end the line with
          unix:/run/ninebrains-factory/gateway.sock instead.
        </p>
      ) : null}
      {connection === 'unreachable' && desktopKey ? (
        <>
          <p className="text-sm text-foreground-muted">
            Building the host now? Put this desktop&apos;s key in its host.env as
            DESKTOP_FACTORY_KEY.
          </p>
          <CopyLine label="Key of this desktop" text={desktopKey} />
        </>
      ) : null}
      {connection === 'version_mismatch' ? (
        <Button
          type="button"
          variant="secondary"
          size="xs"
          className="self-start"
          onClick={() => void onRetry()}
        >
          Try again
        </Button>
      ) : null}
    </div>
  );
}

function CopyLine({ label, text }: { label: string; text: string }) {
  return (
    <div className="flex items-start gap-2">
      <code
        aria-label={label}
        className="min-w-0 flex-1 rounded-md bg-background-1 px-3 py-2 font-mono text-xs break-all"
      >
        {text}
      </code>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        icon
        aria-label="Copy"
        onClick={() => void copyTextToClipboard(text).then(() => toast('Copied'))}
      >
        <CopyIcon />
      </Button>
    </div>
  );
}

function DeviceRow({ device, onRevoke }: { device: FactoryDeviceView; onRevoke(): Promise<void> }) {
  const { label, lastSeenAt, push, repair, role, thisDesktop } = device;
  return (
    <SettingsRow
      label={
        <span className="flex flex-wrap items-center gap-2">
          {label || 'Unnamed device'}
          {thisDesktop ? <Pill>This desktop</Pill> : null}
          {repair ? <Pill variant="warning">Pair again</Pill> : null}
        </span>
      }
      description={
        <>
          {role === 'phone' ? 'Phone' : 'Desktop'}
          {lastSeenAt === null ? null : (
            <>
              {' · last seen '}
              <RelativeTime value={lastSeenAt} />
            </>
          )}
          {push ? (
            <>
              {' · '}
              <PushHealth {...push} />
            </>
          ) : null}
          {repair ? (
            <span className="block">
              This desktop ignores its answers: the phone was paired for another address, or never
              confirmed here. Revoke it, then pair it again.
            </span>
          ) : null}
        </>
      }
      controlClassName="w-auto!"
      control={
        thisDesktop ? null : (
          <Button
            type="button"
            variant="secondary"
            size="xs"
            aria-label={`Revoke ${label || 'unnamed device'}`}
            onClick={() => void onRevoke()}
          >
            Revoke
          </Button>
        )
      }
    />
  );
}

function PushHealth({ subscribed, lastAckAt }: NonNullable<FactoryDeviceView['push']>) {
  if (!subscribed) return <>notifications off</>;
  if (lastAckAt === null) return <>notifications not confirmed yet</>;
  return (
    <>
      notifications confirmed <RelativeTime value={lastAckAt} />
    </>
  );
}
