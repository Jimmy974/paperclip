import { useId, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { authApi } from "@/api/auth";
import { describeError } from "@/api/errors";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";

type ChallengeMethod = "totp" | "backup";

const DEFAULT_FIELD_CLASS_NAME =
  "w-full rounded-md border border-border bg-transparent px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring placeholder:text-muted-foreground/50";

interface TwoFactorChallengeProps {
  /** Runs once the second factor is accepted and the session cookie is set. */
  onVerified: () => void | Promise<void>;
  /** Returns to the password step; the pending challenge is abandoned. */
  onCancel: () => void;
  fieldClassName?: string;
  buttonClassName?: string;
}

/**
 * Second step of a board sign-in for an account with an authenticator app
 * enrolled. The password step has already succeeded and left a short-lived
 * challenge cookie; this form trades a code for the real session.
 */
export function TwoFactorChallenge({
  onVerified,
  onCancel,
  fieldClassName = DEFAULT_FIELD_CLASS_NAME,
  buttonClassName,
}: TwoFactorChallengeProps) {
  const codeId = useId();
  const errorId = useId();
  const trustId = useId();
  const [method, setMethod] = useState<ChallengeMethod>("totp");
  const [code, setCode] = useState("");
  const [trustDevice, setTrustDevice] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mutation = useMutation({
    mutationFn: async () => {
      if (method === "totp") {
        await authApi.verifyTwoFactorTotp({ code: code.replace(/\s+/g, ""), trustDevice });
        return;
      }
      await authApi.verifyTwoFactorBackupCode({ code: code.trim(), trustDevice });
    },
    onSuccess: async () => {
      setError(null);
      await onVerified();
    },
    onError: (err) => {
      setError(describeError(err).body);
    },
  });

  const canSubmit = code.trim().length > 0;

  return (
    <form
      className="space-y-4"
      data-testid="two-factor-challenge"
      onSubmit={(event) => {
        event.preventDefault();
        if (mutation.isPending) return;
        if (!canSubmit) {
          setError("Enter your code to continue.");
          return;
        }
        mutation.mutate();
      }}
    >
      <div>
        <label htmlFor={codeId} className="text-xs text-muted-foreground mb-1 block">
          {method === "totp" ? "Authentication code" : "Backup code"}
        </label>
        <input
          id={codeId}
          name="code"
          className={fieldClassName}
          type="text"
          inputMode={method === "totp" ? "numeric" : "text"}
          autoComplete="one-time-code"
          value={code}
          onChange={(event) => {
            setCode(event.target.value);
            setError(null);
          }}
          required
          aria-required="true"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          autoFocus
        />
        <p className="mt-1 text-xs text-muted-foreground">
          {method === "totp"
            ? "Enter the 6-digit code from your authenticator app."
            : "Enter one of the backup codes you saved when you set up two-factor authentication. Each code works once."}
        </p>
      </div>

      <div className="flex items-center gap-2">
        <Checkbox
          id={trustId}
          checked={trustDevice}
          onCheckedChange={(checked) => setTrustDevice(checked === true)}
        />
        <label htmlFor={trustId} className="text-xs text-muted-foreground">
          Don&apos;t ask again on this device for 30 days
        </label>
      </div>

      {error ? (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      <Button
        type="submit"
        disabled={mutation.isPending}
        aria-disabled={!canSubmit || mutation.isPending}
        className={cn("w-full", buttonClassName, !canSubmit && !mutation.isPending ? "opacity-50" : "")}
      >
        {mutation.isPending ? "Working…" : "Verify"}
      </Button>

      <div className="flex items-center justify-between gap-3">
        <Button type="button" variant="link" size="sm" className="px-0" onClick={onCancel}>
          Back to sign in
        </Button>
        <Button
          type="button"
          variant="link"
          size="sm"
          className="px-0"
          onClick={() => {
            setMethod((current) => (current === "totp" ? "backup" : "totp"));
            setCode("");
            setError(null);
          }}
        >
          {method === "totp" ? "Use a backup code" : "Use authenticator app"}
        </Button>
      </div>
    </form>
  );
}
