import { useId, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { LoaderCircle, ShieldCheck } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { authApi, totpSecretFromUri, type TwoFactorEnrollment } from "@/api/auth";
import { describeError } from "@/api/errors";
import { queryKeys } from "@/lib/queryKeys";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/** Which password-confirmed action the user has opened, if any. */
type PendingAction = "enable" | "disable" | "regenerate";

const ACTION_COPY: Record<PendingAction, { prompt: string; submit: string; working: string }> = {
  enable: {
    prompt: "Confirm your password to start setting up an authenticator app.",
    submit: "Continue",
    working: "Starting…",
  },
  disable: {
    prompt: "Confirm your password to turn off two-factor authentication.",
    submit: "Turn off",
    working: "Turning off…",
  },
  regenerate: {
    prompt: "Confirm your password to replace your backup codes. Your current codes stop working.",
    submit: "Generate new codes",
    working: "Generating…",
  },
};

function BackupCodeList({ codes }: { codes: string[] }) {
  return (
    <div className="space-y-2">
      <div className="text-sm font-medium">Backup codes</div>
      <p className="text-xs text-muted-foreground">
        Save these somewhere safe. Each code signs you in once if you lose your authenticator app, and they are not
        shown again.
      </p>
      <ul
        className="grid grid-cols-2 gap-x-6 gap-y-1 rounded-md border border-border bg-muted/40 p-3 font-mono text-sm"
        data-testid="two-factor-backup-codes"
      >
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Profile control for the optional second sign-in factor: enrol an
 * authenticator app, replace backup codes, or turn the factor off. Every
 * change is confirmed with the account password by the auth server.
 *
 * `available` is false when this instance has no password sign-in to protect:
 * `local_trusted` mode has no sign-in at all, and a Cloud-managed instance
 * signs in through Cloud. The section then explains why instead of asking for
 * a password the account does not have.
 *
 * `manageWhenEnabled` is false on the required-enrolment screen, which only
 * walks a new account through turning the factor on: replacing codes and
 * turning it off stay in the profile.
 */
export function TwoFactorSettings({
  enabled,
  available,
  manageWhenEnabled = true,
}: {
  enabled: boolean;
  available: boolean;
  manageWhenEnabled?: boolean;
}) {
  const queryClient = useQueryClient();
  const passwordId = useId();
  const codeId = useId();
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
  const [password, setPassword] = useState("");
  const [enrollment, setEnrollment] = useState<TwoFactorEnrollment | null>(null);
  const [code, setCode] = useState("");
  const [freshBackupCodes, setFreshBackupCodes] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  function closeAction() {
    setPendingAction(null);
    setPassword("");
    setError(null);
  }

  // Enabling and disabling both rotate the session, so the cached session is
  // refetched rather than patched.
  async function refreshSession() {
    await queryClient.invalidateQueries({ queryKey: queryKeys.auth.session });
  }

  const actionMutation = useMutation({
    mutationFn: async (action: PendingAction) => {
      if (action === "enable") {
        return { action, enrollment: await authApi.enableTwoFactor({ password }) } as const;
      }
      if (action === "disable") {
        await authApi.disableTwoFactor({ password });
        return { action } as const;
      }
      return { action, backupCodes: await authApi.regenerateTwoFactorBackupCodes({ password }) } as const;
    },
    onSuccess: async (result) => {
      closeAction();
      if (result.action === "enable") {
        setFreshBackupCodes(null);
        setEnrollment(result.enrollment);
        return;
      }
      if (result.action === "regenerate") {
        setFreshBackupCodes(result.backupCodes);
        return;
      }
      setFreshBackupCodes(null);
      await refreshSession();
    },
    onError: (err) => {
      setError(describeError(err).body);
    },
  });

  const verifyMutation = useMutation({
    mutationFn: () => authApi.verifyTwoFactorTotp({ code: code.replace(/\s+/g, "") }),
    onSuccess: async () => {
      setError(null);
      setCode("");
      // Keep the codes on screen after the QR step closes: this is the only
      // time the user can copy them.
      setFreshBackupCodes(enrollment?.backupCodes ?? null);
      setEnrollment(null);
      await refreshSession();
    },
    onError: (err) => {
      setError(describeError(err).body);
    },
  });

  const manualKey = enrollment ? totpSecretFromUri(enrollment.totpUri) : null;
  const copy = pendingAction ? ACTION_COPY[pendingAction] : null;

  return (
    <section className="space-y-4" aria-label="Two-factor authentication">
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-5 w-5 text-muted-foreground" />
          <h2 className="text-base font-semibold">Two-factor authentication</h2>
          <Badge variant={enabled && available ? "default" : "secondary"} data-testid="two-factor-status">
            {!available ? "Not available" : enabled ? "On" : "Off"}
          </Badge>
        </div>
        <p className="max-w-2xl text-sm text-muted-foreground">
          Ask for a code from an authenticator app, in addition to your password, when you sign in. Command-line
          tokens you have already approved keep working without a code.
        </p>
      </div>

      {!available ? (
        <p className="max-w-2xl text-sm text-muted-foreground" data-testid="two-factor-unavailable">
          This instance does not use password sign-in, so there is no sign-in for a code to protect. Two-factor
          authentication is available when the instance runs in authenticated mode with its own sign-in form.
        </p>
      ) : null}

      {error ? (
        <div role="alert" className="max-w-2xl rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      ) : null}

      {!available ? null : enrollment ? (
        <form
          className="max-w-2xl space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (verifyMutation.isPending || !code.trim()) return;
            verifyMutation.mutate();
          }}
        >
          <div className="flex flex-wrap items-start gap-5">
            <div className="rounded-md border border-border bg-white p-3">
              <QRCodeSVG value={enrollment.totpUri} size={168} title="Authenticator app setup code" />
            </div>
            <div className="min-w-0 flex-1 space-y-2 text-sm">
              <p>Scan this code with an authenticator app such as Google Authenticator, Microsoft Authenticator or 1Password.</p>
              {manualKey ? (
                <p className="text-muted-foreground">
                  Can&apos;t scan? Enter this key by hand:{" "}
                  <code className="break-all font-mono text-foreground" data-testid="two-factor-manual-key">{manualKey}</code>
                </p>
              ) : null}
            </div>
          </div>

          <BackupCodeList codes={enrollment.backupCodes} />

          <div className="space-y-2">
            <Label htmlFor={codeId}>Code from your app</Label>
            <Input
              id={codeId}
              value={code}
              onChange={(event) => {
                setCode(event.target.value);
                setError(null);
              }}
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="123456"
            />
            <p className="text-xs text-muted-foreground">
              Two-factor authentication turns on once this code is accepted.
            </p>
          </div>

          <div className="flex items-center justify-between gap-3">
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setEnrollment(null);
                setCode("");
                setError(null);
              }}
              disabled={verifyMutation.isPending}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={verifyMutation.isPending || !code.trim()}>
              {verifyMutation.isPending ? <LoaderCircle className="size-4 animate-spin" /> : <ShieldCheck className="size-4" />}
              {verifyMutation.isPending ? "Verifying…" : "Turn on"}
            </Button>
          </div>
        </form>
      ) : pendingAction && copy ? (
        <form
          className="max-w-2xl space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (actionMutation.isPending || !password) return;
            actionMutation.mutate(pendingAction);
          }}
        >
          <div className="space-y-2">
            <Label htmlFor={passwordId}>Password</Label>
            <Input
              id={passwordId}
              type="password"
              value={password}
              onChange={(event) => {
                setPassword(event.target.value);
                setError(null);
              }}
              autoComplete="current-password"
              autoFocus
            />
            <p className="text-xs text-muted-foreground">{copy.prompt}</p>
          </div>
          <div className="flex items-center justify-between gap-3">
            <Button type="button" variant="outline" onClick={closeAction} disabled={actionMutation.isPending}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant={pendingAction === "disable" ? "destructive" : "default"}
              disabled={actionMutation.isPending || !password}
            >
              {actionMutation.isPending ? <LoaderCircle className="size-4 animate-spin" /> : null}
              {actionMutation.isPending ? copy.working : copy.submit}
            </Button>
          </div>
        </form>
      ) : (
        <div className="max-w-2xl space-y-4">
          {freshBackupCodes ? <BackupCodeList codes={freshBackupCodes} /> : null}
          <div className="flex flex-wrap items-center justify-end gap-3">
            {enabled && !manageWhenEnabled ? null : enabled ? (
              <>
                <Button type="button" variant="outline" onClick={() => setPendingAction("regenerate")}>
                  New backup codes
                </Button>
                <Button type="button" variant="outline" onClick={() => setPendingAction("disable")}>
                  Turn off
                </Button>
              </>
            ) : (
              <Button type="button" onClick={() => setPendingAction("enable")}>
                <ShieldCheck className="size-4" />
                Set up authenticator app
              </Button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
