import { cn } from "@/lib/utils"
import { AnalyticsPreferenceControl } from "@/components/runtime/analytics-consent"

export const PRIVACY_POLICY = {
  title: "Privacy Policy",
  description: "How Alook collects, uses, and protects your personal information.",
  lastUpdated: "November 24, 2026",
} as const

const linkClass =
  "underline decoration-foreground/30 underline-offset-3 transition-colors hover:decoration-foreground/60"

export function PrivacyPolicyContent({ className, showAnalyticsChoices = false }: { className?: string; showAnalyticsChoices?: boolean }) {
  return (
    <div className={cn(className)} data-privacy-policy={PRIVACY_POLICY.lastUpdated}>
      <p className="mb-12 text-sm text-muted-foreground">
        Last updated: {PRIVACY_POLICY.lastUpdated}
        <a href="/privacy#account-deletion" className={cn(linkClass, "mt-2 block w-fit")}>
          Delete your Alook AI account
        </a>
      </p>

      <div className="prose prose-neutral max-w-[65ch] space-y-8 text-[1.0625rem] leading-relaxed dark:prose-invert">
        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">Interpretation and Definitions</h2>
          <p className="text-foreground/80">
            In this Privacy Policy, &quot;Company&quot; (referred to as &quot;We&quot;,
            &quot;Us&quot;, or &quot;Our&quot;) refers to Alook AI. &quot;Service&quot; refers to
            the Alook platform accessible at{" "}
            <a href="https://alook.ai" className={linkClass}>alook.ai</a>.
            &quot;You&quot; means the individual accessing or using our Service.
            &quot;Personal Data&quot; is any information that relates to an identified or
            identifiable individual.
          </p>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">
            Collecting and Using Your Personal Data
          </h2>

          <h3 className="mt-8 mb-3 text-lg font-medium">Types of Data Collected</h3>

          <h4 className="mt-6 mb-2 text-base font-medium">Personal Data</h4>
          <p className="text-foreground/80">
            While using Our Service, We may ask You to provide Us with certain personally
            identifiable information that can be used to contact or identify You, including
            but not limited to:
          </p>
          <ul className="mt-3 list-disc space-y-2 pl-6 text-foreground/80">
            <li>Email address</li>
            <li>Name</li>
            <li>Usage data</li>
          </ul>

          <h4 className="mt-6 mb-2 text-base font-medium">Usage Data</h4>
          <p className="text-foreground/80">
            Necessary diagnostic data may be processed to keep the Service secure and reliable.
            This includes mandatory, redacted client error and crash diagnostics (such as platform,
            app or build version, sanitized route template, error type, truncated stack frames, and
            update recovery state) sent automatically regardless of optional analytics preferences.
            These diagnostics exclude message content, emails, tokens, local file paths, and account
            identifiers, and are not linked to user accounts or advertising.
            Google receives page and feature signals when You use our public website and Blog,
            even without analytics cookies. We use Google Ads on our public pages to measure
            whether an ad click led to a new Alook account. Google may receive ad click identifiers
            and a registration conversion signal. We keep ad personalization and remarketing disabled
            and exclude chat content and account details from the registration signal.
          </p>

          <h4 className="mt-6 mb-2 text-base font-medium">
            Information from Third-Party Social Login
          </h4>
          <p className="text-foreground/80">
            Alook allows You to create an account and log in through third-party services
            including Google and GitHub. If You decide to register through or grant us access
            to a third-party service, We may collect Personal Data already associated with
            Your account, such as Your name and email address.
          </p>

          <h4 className="mt-6 mb-2 text-base font-medium">Tracking Technologies and Cookies</h4>
          <p className="text-foreground/80">
            We use necessary cookies to provide sign-in, security, and saved preferences. We use
            optional analytics and Google Ads conversion measurement by default. Your choice is saved in a first-party
            cookie for 180 days and can be changed using the preference control on the{" "}
            <a href="/privacy#analytics-choices" className={linkClass}>Privacy page</a> at any time.
            Choose Only necessary to prevent optional analytics cookies and turn off Google Ads
            conversion measurement. Google Analytics still receives signals without analytics
            cookies on our public website and Blog.
          </p>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">Use of Your Personal Data</h2>
          <p className="text-foreground/80">
            We may use Your Personal Data for the following purposes:
          </p>
          <ul className="mt-3 list-disc space-y-2 pl-6 text-foreground/80">
            <li>
              <strong>To provide and maintain our Service</strong>, including processing and
              delivering AI agent tasks on your behalf.
            </li>
            <li>
              <strong>To manage Your Account</strong> and provide You with access to
              functionalities of the Service available to registered users.
            </li>
            <li>
              <strong>To contact You</strong> by email or other equivalent forms of electronic
              communication regarding updates or informative communications related to the
              Service.
            </li>
            <li>
              <strong>To manage Your requests</strong> and attend to any requests You make to Us.
            </li>
            <li>
              <strong>For business transfers</strong> in connection with any merger, sale of
              company assets, financing, or acquisition of all or a portion of Our business.
            </li>
            <li>
              <strong>For other purposes</strong> such as data analysis, identifying usage
              trends, and improving our Service.
            </li>
          </ul>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">Sharing Your Personal Data</h2>
          <p className="text-foreground/80">
            We may share Your personal information in the following situations:
          </p>
          <ul className="mt-3 list-disc space-y-2 pl-6 text-foreground/80">
            <li>
              <strong>With Service Providers:</strong> We share data with third-party AI model
              providers to power agent capabilities. Data sent to these providers is governed
              by their respective privacy policies. We minimize the data shared and only send
              what is necessary to fulfill Your requests.
            </li>
            <li>
              <strong>For business transfers:</strong> In connection with a merger, acquisition,
              or asset sale, Your Personal Data may be transferred.
            </li>
            <li>
              <strong>With Your consent:</strong> We may disclose Your personal information for
              any other purpose with Your consent.
            </li>
          </ul>
          <p className="mt-4 text-foreground/80">
            We do not sell Your Personal Data to third parties.
          </p>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">Retention of Your Personal Data</h2>
          <p className="text-foreground/80">
            We will retain Your Personal Data only for as long as is necessary for the
            purposes set out in this Privacy Policy. We will retain and use Your data to
            the extent necessary to comply with our legal obligations, resolve disputes,
            and enforce our agreements.
          </p>
          <p className="mt-4 text-foreground/80">
            Usage Data is generally retained for a shorter period of time, except when it
            is used to strengthen security or improve the functionality of Our Service.
          </p>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">Security of Your Personal Data</h2>
          <p className="text-foreground/80">
            The security of Your Personal Data is important to Us. Your data is stored
            securely using industry-standard encryption. Agent workspaces are isolated per
            user. However, no method of transmission over the Internet or method of electronic
            storage is 100% secure. While We strive to use commercially acceptable means to
            protect Your Personal Data, We cannot guarantee its absolute security.
          </p>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">Children&apos;s Privacy</h2>
          <p className="text-foreground/80">
            Our Service does not address anyone under the age of 13. We do not knowingly
            collect personally identifiable information from anyone under the age of 13.
            If You are a parent or guardian and You are aware that Your child has provided
            Us with Personal Data, please contact Us. If We become aware that We have
            collected Personal Data from anyone under the age of 13 without verification
            of parental consent, We will take steps to remove that information.
          </p>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">Your Data Rights</h2>
          <p className="text-foreground/80">
            You have the right to access, update, or delete Your Personal Data at any time.
            You can manage certain information through Your Account settings, or contact Us
            directly to request assistance with these actions.
          </p>
        </section>

        <section id="account-deletion" className="scroll-mt-24">
          <h2 className="mt-10 mb-4 text-xl font-semibold">Delete your Alook AI account</h2>
          <p className="text-foreground/80">
            You can delete your account in Alook or sign in at{" "}
            <a href="https://alook.ai/c" className={linkClass}>alook.ai</a>{" "}
            in your browser. You do not need to reinstall the app to use the website.
          </p>
          <ol className="mt-3 list-decimal space-y-2 pl-6 text-foreground/80">
            <li>
              On a phone, use the back arrow to return to the channel list if a
              conversation is open. Open the gear icon labeled <strong>User settings</strong>{" "}
              beside your name, then select <strong>My Profile</strong>.
            </li>
            <li>
              Select <strong>Delete account</strong>, read the notice, then select{" "}
              <strong>Send deletion code</strong>.
            </li>
            <li>
              Enter the six-digit code sent to the email address shown, then select{" "}
              <strong>Delete account</strong> to confirm. Account deletion is permanent.
            </li>
          </ol>
          <h3 className="mt-8 mb-3 text-lg font-medium">Data we delete</h3>
          <p className="text-foreground/80">
            We remove your profile, sign-in data, messages, agents and account settings.
            We also delete servers you own and threads attached to your messages,
            including other members&apos; content in those servers or threads. Other users&apos;
            accounts remain. If cleanup needs a retry, the sign-in page shows{" "}
            <strong>Account deletion requested</strong> while your sign-in stays disabled.
          </p>
          <h3 className="mt-8 mb-3 text-lg font-medium">Data that can remain</h3>
          <p className="text-foreground/80">
            Some uploaded files can remain after you delete your account, including files
            still used in other people&apos;s messages or emails. We cannot confirm a fixed
            deletion date for these files.
          </p>
          <p className="mt-4 text-foreground/80">
            Account deletion does not remove copies saved on your devices or records held
            by your sign-in, payment or AI providers.
          </p>
          <h3 className="mt-8 mb-3 text-lg font-medium">Request deletion help</h3>
          <p className="text-foreground/80">
            If you cannot sign in or access your account email, you can request help with
            account deletion at{" "}
            <a href="mailto:support@alook.ai?subject=Alook%20AI%20account%20deletion" className={linkClass}>
              support@alook.ai
            </a>.
          </p>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">Changes to This Privacy Policy</h2>
          <p className="text-foreground/80">
            We may update Our Privacy Policy from time to time. We will notify You of any
            changes by posting the new Privacy Policy on this page and updating the
            &quot;Last updated&quot; date at the top. You are advised to review this Privacy
            Policy periodically for any changes.
          </p>
        </section>

        <section>
          <h2 className="mt-10 mb-4 text-xl font-semibold">Contact Us</h2>
          <p className="text-foreground/80">
            If you have any questions about this Privacy Policy, You can contact us at{" "}
            <a href="mailto:support@alook.ai" className={linkClass}>
              support@alook.ai
            </a>
            {"."}
          </p>
        </section>
      </div>

      {showAnalyticsChoices ? <div className="mt-12"><AnalyticsPreferenceControl /></div> : null}
    </div>
  )
}
