import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "react-toastify";
import { supabase } from "@/supabaseClient";
import { useProfileStore } from "@store/useProfileStore";

function readAuthErrorFromUrl() {
  const hashParams = new URLSearchParams(window.location.hash.slice(1));
  const searchParams = new URLSearchParams(window.location.search);
  const error = hashParams.get("error") || searchParams.get("error");
  if (!error) return null;
  const description =
    hashParams.get("error_description") || searchParams.get("error_description");
  return description
    ? description.replace(/\+/g, " ")
    : "This password reset link is invalid or has expired.";
}

export const ResetPassword = () => {
  const navigate = useNavigate();
  const [status, setStatus] = useState(() =>
    readAuthErrorFromUrl() ? "invalid" : "checking"
  );
  const [linkError, setLinkError] = useState(() => readAuthErrorFromUrl());
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [formError, setFormError] = useState(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (status === "invalid") return;

    let active = true;
    let fallbackTimer = null;

    const markReady = () => {
      if (!active) return;
      if (window.location.hash) {
        window.history.replaceState(null, "", window.location.pathname);
      }
      setStatus("ready");
    };

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (!active) return;
      if (
        (event === "PASSWORD_RECOVERY" || event === "SIGNED_IN") &&
        session
      ) {
        markReady();
      }
    });

    const hasHashTokens = window.location.hash.includes("access_token=");
    const hasCode = new URLSearchParams(window.location.search).has("code");

    supabase.auth.getSession().then(({ data: { session } }) => {
      if (!active) return;
      if (session) {
        markReady();
        return;
      }
      // Give Supabase a brief moment to finish exchanging hash/code tokens
      // before concluding the link is missing or expired.
      fallbackTimer = setTimeout(async () => {
        if (!active) return;
        const {
          data: { session: retrySession },
        } = await supabase.auth.getSession();
        if (!active) return;
        if (retrySession) {
          markReady();
        } else {
          setLinkError(
            "This password reset link is invalid or has expired. Ask an admin for a new link or request one from the sign-in page."
          );
          setStatus("invalid");
        }
      }, hasHashTokens || hasCode ? 2000 : 300);
    });

    return () => {
      active = false;
      subscription.unsubscribe();
      if (fallbackTimer) clearTimeout(fallbackTimer);
    };
  }, [status]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setFormError(null);

    if (password.length < 6) {
      setFormError("Password must be at least 6 characters.");
      return;
    }
    if (password !== confirmPassword) {
      setFormError("Passwords do not match.");
      return;
    }

    setSubmitting(true);
    try {
      const { data, error } = await supabase.auth.updateUser({ password });
      if (error) {
        setFormError(error.message);
        return;
      }

      if (data?.user?.id) {
        const { error: profileError } = await supabase
          .from("profiles")
          .upsert({ id: data.user.id, has_password: true });
        if (profileError) {
          console.error("Failed to mark has_password:", profileError.message);
        } else {
          useProfileStore.getState().fetchAndSetUserProfile(data.user.id);
        }
      }

      toast.success("Password updated!");
      setStatus("done");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#f0fafa] dark:bg-neutral-950 flex flex-col items-center justify-start pt-12 px-5">
      <div className="flex flex-col items-center gap-3 mb-8">
        <div className="w-16 h-16 bg-[#0e9496] rounded-full flex items-center justify-center text-2xl">
          🕎
        </div>
        <h1 className="text-2xl font-bold text-[#0b2020] dark:text-white">
          Fellowship
        </h1>
        <p className="text-sm text-[#3d6e70] dark:text-gray-400">
          Reset your password
        </p>
      </div>

      <div className="w-full max-w-sm bg-white dark:bg-neutral-900 border border-[#c8e8e9] dark:border-neutral-700 rounded-2xl p-6 shadow-sm">
        {status === "checking" && (
          <div className="flex flex-col items-center gap-3 py-6">
            <div className="w-8 h-8 border-4 border-[#0e9496] border-t-transparent rounded-full animate-spin" />
            <p className="text-sm text-[#3d6e70] dark:text-gray-400">
              Verifying your reset link…
            </p>
          </div>
        )}

        {status === "invalid" && (
          <div className="space-y-4 text-center">
            <p className="text-sm text-red-600 dark:text-red-400">{linkError}</p>
            <button
              type="button"
              onClick={() => navigate("/login")}
              className="w-full py-2.5 px-4 rounded-lg bg-[#0e9496] text-white text-sm font-medium hover:bg-[#0b7678] transition-colors"
            >
              Back to Sign In
            </button>
          </div>
        )}

        {status === "ready" && (
          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-[#3d6e70] dark:text-gray-300 mb-1">
                New password
              </label>
              <input
                type="password"
                required
                minLength={6}
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full px-3 py-2 border border-[#c8e8e9] dark:border-neutral-600 rounded-lg bg-[#f0fafa] dark:bg-neutral-800 text-[#0b2020] dark:text-white text-sm focus:ring-2 focus:ring-[#0e9496] focus:border-transparent"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-[#3d6e70] dark:text-gray-300 mb-1">
                Confirm new password
              </label>
              <input
                type="password"
                required
                minLength={6}
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                className="w-full px-3 py-2 border border-[#c8e8e9] dark:border-neutral-600 rounded-lg bg-[#f0fafa] dark:bg-neutral-800 text-[#0b2020] dark:text-white text-sm focus:ring-2 focus:ring-[#0e9496] focus:border-transparent"
              />
            </div>

            {formError && (
              <p role="alert" className="text-sm text-red-600 dark:text-red-400">
                {formError}
              </p>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full py-2.5 px-4 rounded-lg bg-[#0e9496] text-white text-sm font-medium hover:bg-[#0b7678] transition-colors disabled:opacity-50"
            >
              {submitting ? "Updating…" : "Set new password"}
            </button>
          </form>
        )}

        {status === "done" && (
          <div className="space-y-4 text-center">
            <p className="text-sm text-[#0b2020] dark:text-gray-200">
              Your password has been updated. You&apos;re signed in and ready to go.
            </p>
            <button
              type="button"
              onClick={() => navigate("/")}
              className="w-full py-2.5 px-4 rounded-lg bg-[#0e9496] text-white text-sm font-medium hover:bg-[#0b7678] transition-colors"
            >
              Continue to Fellowship
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
