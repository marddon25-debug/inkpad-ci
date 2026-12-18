import type { Metadata } from "next";
import Link from "next/link";
import { APP_SWAP_FEE_LABEL } from "@/lib/appFee";

export const metadata: Metadata = {
  title: "Terms and disclosures",
  description: "What this platform does, what it cannot do, and what we can do with money that passes through it.",
};

/**
 * The disclosures that have to exist BEFORE this takes real money.
 *
 * Written as plain statements rather than boilerplate on purpose: several of these are
 * uncomfortable (we can retain unacted-on funds; a passed governance vote does not execute;
 * a badge is an opinion), and a user who only reads the headings must still come away with
 * the true picture. Anything phrased so that a reasonable person would be surprised later is
 * a defect in this page, not a detail.
 *
 * NOT LEGAL ADVICE AND NOT A SUBSTITUTE FOR A LAWYER. This is an honest description of what
 * the code does, written by the people who wrote the code. A qualified lawyer in the operating
 * jurisdiction must review it, and will likely need to add jurisdiction-specific terms
 * (entity, governing law, dispute resolution, sanctions and restricted persons, tax).
 */
export default function TermsPage() {
  return (
    <div className="mx-auto max-w-3xl">
      <h1 className="page-title">Terms and disclosures</h1>
      <p className="mt-2 text-sm leading-relaxed text-mut">
        What this platform does, what it cannot do, and what we can do with money that passes through it.
        Read section 2 before you commit funds.
      </p>

      <Callout>
        Nothing here is investment advice or a recommendation to buy or sell anything. Tokens
        launched here can and often do go to zero. Only commit what you can lose entirely.
      </Callout>

      <S n="1" title="What this is">
        <P>
          A launchpad. You deploy an ERC-20, it is paired against a decentralised exchange, and the
          liquidity position is either burned or held in our locker under a timelock, whichever you
          chose at launch (<B>section 9</B>). The contracts are public and immutable once deployed.
          We do not custody your token and cannot mint, freeze or claw back anyone&apos;s balance.
        </P>
        <P>
          We are not a broker, an exchange or an investment adviser, and we do not vet the merit of
          any project that launches here. Liquidity that chose LOCK rather than BURN sits in our
          locker until its unlock time, and <B>can only ever be released to its beneficiary</B>{" "}
          (<B>section 9</B>).
        </P>
      </S>

      <S n="2" title="Money we can retain and redeploy" tone="warn">
        <P>
          <B>Funds committed through this platform that nobody claims or acts on for 90 days are
          retained by us.</B> After that we can redeploy them, including by buying back a token when
          holders vote for it.
        </P>
        <P>
          A passing buyback vote <B>authorises</B> that; it does not move anything by itself. We
          execute buybacks by hand and no contract compels us to. If that is not acceptable, do not
          commit funds here.
        </P>
      </S>

      <S n="3" title="Governance is a signal, not an instruction">
        <P>
          Your eligibility to vote and the weight of your vote are on-chain facts we read. <B>The
          count itself is ours</B>, made off-chain by our server. A passed vote is a weighted record
          of what holders want. It does not execute.
        </P>
        <P>
          Vote weight is meant to be your balance at the proposal&apos;s block, but public RPC
          providers keep roughly 25 minutes of history, so that read usually fails and we fall back
          to your live balance. <B>Moving tokens to a second wallet and voting again is therefore
          possible</B>, and is normal rather than an exploit.
        </P>
        <P>
          A community takeover vote to redirect a creator&apos;s fee stream <B>cannot be executed
          on-chain at all.</B> The rewards contract only lets the creator hand it over, so if a
          creator disappears nobody can redirect it, including the holders who voted to.
        </P>
      </S>

      <S n="4" title="Badges are our opinion, not a guarantee">
        <P>
          <B>KYC</B> means an identity document was checked. It says nothing about whether a project
          is honest or a token is a good idea.
        </P>
        <P>
          <B>Vetted</B> means we formed a favourable view of the team&apos;s intent. That is our
          opinion. It is not an endorsement of the token, not a prediction, and not investment
          advice. We can be wrong and we can be deceived.
        </P>
        <P>
          The application fee buys a review. <B>It never buys a badge</B>, and paying it does not
          entitle you to one.
        </P>
      </S>

      <S n="5" title="Paid promotion">
        <P>
          Campaigns on the creator desk are <B>paid promotion</B>: the project paid those people to
          post about its token. We label it wherever it appears, and we do not rank creators by what
          a token&apos;s price did.
        </P>
      </S>

      <S n="6" title="Safety tools are evidence, not a verdict">
        <P>
          The scanner reports what it can read on-chain and from public sources: holder concentration,
          liquidity state, taxes, contract authorities, verified source, and patterns consistent with
          coordinated buying. <B>A clean scan is not a safe token</B> and an alarming one is not proof
          of intent. Checks that cannot run are reported as unknown rather than as passes.
        </P>
        <P>
          A verified dApp listing is a snapshot plus ongoing monitoring of the contract&apos;s code and
          upgrade pointers. It fails automatically if those change. It does not make a dApp safe to
          use.
        </P>
      </S>

      <S n="7" title="Taxes, fees and what they actually catch" tone="warn">
        <P>
          A creator tax applies to trades. <B>On a Uniswap v3 launch, the sell tax only applies to
          sells routed through this app.</B> Sells through Uniswap directly, through an aggregator, or
          through any other router pay nothing, and holder dividends funded by that tax are reduced
          accordingly. Choose the v2 or hook-based venue if you need the tax on every route. A bonding
          curve on a chain whose graduation venue is v2 becomes a v2 token the moment it graduates,
          and everything below then applies to it.
        </P>
        <P>
          On a v2 / PancakeSwap launch the tax is charged by the token on every transfer into and out
          of the pair. That is what makes it apply to every route, and it has a consequence that is
          easy to read as a broken app: <B>a sell sent through a router&apos;s plain</B>{" "}
          <i>swapExactTokensForTokens</i> <B>reverts instead of paying the tax.</B> Sells have to go
          through <i>swapExactTokensForTokensSupportingFeeOnTransferTokens</i>, which is what this app
          uses and what most aggregators offer as an option rather than a default. Buys are
          unaffected. Nobody can switch this off: it is a property of every transfer-taxed token on a
          v2 pair.
        </P>
        <P>
          The same tax applies to liquidity. <B>That includes adding and removing liquidity.</B>{" "}
          Adding liquidity to a taxed token mints you fewer LP tokens than the amounts you sent are
          worth - about 2% fewer at a 2% tax - and the difference goes to the liquidity providers
          already there. Removing liquidity pays out the token side net of the same rate. Neither
          reverts and neither warns you first, and we cannot switch it off for one leg.
        </P>
        <P>
          A v2 / PancakeSwap pair is a <B>shared</B> pool. Anyone can add liquidity to it, including
          before a launch graduates into it. Burning or locking the LP puts the launch&apos;s own
          liquidity beyond reach - all of it, always - but says nothing about liquidity somebody else
          put in, which stays theirs and can be withdrawn at any time. A launch whose venue was
          co-funded that way can therefore see its pool shrink without anybody breaking a lock. The
          graduation contract publishes the exact split.
        </P>
        <P>
          We take a platform fee per trade. Trades and bundles built by this app also pay a separate{" "}
          {APP_SWAP_FEE_LABEL} app fee, shown as its own line before you sign (not on a launch&apos;s own bonding
          curve, whose contract already takes its fee). Network gas is yours and is not refundable, including when
          a transaction reverts.
        </P>
        <P>
          When a graduation into a v2 pair ends holding more quote than the fixed graduation ratio can
          put into the pool - which happens when somebody parked liquidity in the pair at a price
          nobody chose - <B>that surplus is ours</B>. The pool is funded with the whole raise first;
          only what is left on top of it, and only quote a third party put into the venue, is taken as
          platform revenue. It is emitted on-chain with every migration.
        </P>
        <P>
          If you select a dividend token, holders are paid in that token. Some tokens, including most
          tokenised real-world assets, restrict who may receive them, and some can freeze individual
          addresses. <B>A holder who is not permitted to receive that token cannot claim.</B> We do not
          control that and cannot override it.
        </P>
      </S>

      <S n="8" title="What is public, and what &quot;private&quot; means here">
        <P>
          Your trades are public on-chain. Anyone can read them, and anyone can compute your profit
          and loss from them.
        </P>
        <P>
          The PnL setting on your profile controls <B>whether we publish it</B>. It cannot make your
          trading private: turning it off removes it from our pages and our API, not from the
          blockchain.
        </P>
      </S>

      <S n="9" title="A lock is a date, not custody" tone="warn">
        <P>
          <B>Burned</B> is final. The position is sent to an address nobody controls, and nobody,
          including us, can retrieve it. It is the only disposition that depends on nothing at all.
        </P>
        <P>
          <B>Locked means our locker holds it for its beneficiary.</B> Releasing it takes no
          recipient: it pays the beneficiary and nobody else, so we cannot withdraw that LP or send
          it anywhere, including to ourselves. The one power we keep is the date - <B>we can push the
          unlock time further out at any time</B>, without the creator&apos;s agreement. So the date
          is ours and the money is not.
        </P>
        <P>
          The beneficiary is the creator, and only the beneficiary can reassign it. Where a launch had
          no creator wallet and the platform launched it, <B>the beneficiary is us</B>, and that lock
          is recorded on-chain as platform custody. Every lock is public at{" "}
          <Link href="/lock" className="text-acc hover:underline">/lock</Link> with its amount, unlock
          date and beneficiary. If you need liquidity that nobody can ever withdraw, the answer is
          burn, and we say so on the launch form.
        </P>
        <P>
          Both lockers work this way. A bonding curve that graduates onto a Uniswap-v2 or PancakeSwap
          pair puts its LP in a second locker under the same rule, and the proof page names which of
          the two is holding a given position.
        </P>
      </S>

      <S n="10" title="Availability, and things outside our control">
        <P>
          This is software provided as-is, with no warranty. Blockchains reorganise, RPC providers
          fail, price feeds go stale, and third-party exchanges change without notice. We may be
          unable to display accurate data, or any at all.
        </P>
        <P>
          We cannot submit your token to any third-party aggregator or guarantee it appears on one.
          They crawl on-chain activity on their own schedule. Testnet launches do not appear anywhere.
        </P>
        <P>
          Smart contracts can contain defects. Ours have been reviewed internally and parts of them are
          pending external audit; a token page will say when a venue is not audited. An audit reduces
          risk and does not remove it.
        </P>
      </S>

      <S n="11" title="Your responsibilities">
        <P>
          You are responsible for the security of your wallet and keys. <B>We will never ask for your
          seed phrase or private key, and there is nowhere on this site to enter one.</B> Anyone asking
          you for one, in our name or any other, is stealing from you.
        </P>
        <P>
          You are responsible for complying with the law where you live, including securities,
          sanctions and tax law. Launching a token may carry obligations we cannot advise you on.
        </P>
      </S>

      <S n="12" title="Changes">
        <P>
          We can change these terms. Material changes will be shown in the app rather than only
          published here. Continuing to use the platform after a change means you accept it.
        </P>
      </S>

      <div className="glass mt-8 p-5">
        <div className="label">Still unclear</div>
        <p className="mt-1.5 text-sm leading-relaxed text-mut">
          If anything above is ambiguous, treat the more cautious reading as the correct one and ask
          before committing funds.
        </p>
        <p className="mt-3 text-sm text-mut">
          <Link href="/" className="text-acc hover:underline">Back to the launchpad</Link>
        </p>
      </div>
    </div>
  );
}

function S({ n, title, tone, children }: { n: string; title: string; tone?: "warn"; children: React.ReactNode }) {
  return (
    <section className={`glass mt-4 p-5 ${tone === "warn" ? "border-warn/30" : ""}`}>
      <h2 className="flex items-baseline gap-2.5 font-display text-lg font-extrabold">
        <span className="font-mono text-sm text-acc">{n}</span>
        {title}
      </h2>
      <div className="mt-2 space-y-2.5">{children}</div>
    </section>
  );
}

const P = ({ children }: { children: React.ReactNode }) => (
  <p className="text-sm leading-relaxed text-mut">{children}</p>
);

const B = ({ children }: { children: React.ReactNode }) => (
  <b className="text-fg">{children}</b>
);

function Callout({ children }: { children: React.ReactNode }) {
  return (
    <div className="glass mt-5 border-warn/40 bg-warn/[0.06] p-4">
      <p className="text-sm leading-relaxed text-warn">{children}</p>
    </div>
  );
}
