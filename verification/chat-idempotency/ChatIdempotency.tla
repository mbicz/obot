---- MODULE ChatIdempotency ----
EXTENDS Naturals, FiniteSets

\* Bounded model of app/server/index.ts:chat, app/server/chat-service.ts, and
\* app/server/ledger.ts after the durable claim/coalescing change. All clients use
\* one InputId, one workspace, and the same text. See SKILL.md for scope.
CONSTANTS Clients, MaxAttempts, MaxFailures, UniqueOwner, AllowClaimLoss

ASSUME Clients /= {}
ASSUME MaxAttempts \in 1..2
ASSUME MaxFailures \in 0..1
ASSUME UniqueOwner \in BOOLEAN
ASSUME AllowClaimLoss \in BOOLEAN

VARIABLES pc, attempts, result, owners, replies, claim, idemRecorded, failures
vars == <<pc, attempts, result, owners, replies, claim, idemRecorded, failures>>

\* new            no HTTP attempt yet
\* awaiting       the durable claim exists and the owner entry is committed
\* ok             this HTTP request returned the agent ChatMessage
\* provider_error provider.reply failed; HTTP 503 was returned, claim retained
\* db_error       a synchronous duplicate insert was rejected; HTTP 500 was returned
PcStates == {"new", "awaiting", "ok", "provider_error", "db_error"}
Results == {"none", "waiting", "reply", "provider_error", "db_error"}

Init ==
    /\ pc = [c \in Clients |-> "new"]
    /\ attempts = [c \in Clients |-> 0]
    /\ result = [c \in Clients |-> "none"]
    /\ owners = 0
    /\ replies = 0
    /\ claim = 0
    /\ idemRecorded = FALSE
    /\ failures = 0

\* index.ts chat -> ChatService.submit -> #perform. There is no await between the
\* command read/claim and the owner append, so this is one action in the single-server
\* model. Claim = 1 means the durable commands row exists:
\*   - a concurrent attempt coalesces onto the same in-flight turn instead of
\*     inserting a second owner row or failing;
\*   - a retry after a provider failure reuses the claim and the owner row.
\* entries.id is UNIQUE in ledger.ts. UniqueOwner = FALSE is the scripted negative
\* variant corresponding to removing only that database guard.
Request(c) ==
    /\ pc[c] \in {"new", "provider_error", "db_error"}
    /\ attempts[c] < MaxAttempts
    /\ attempts' = [attempts EXCEPT ![c] = @ + 1]
    /\ IF idemRecorded
       THEN
            \* The recorded reply still exists; replay it without a model call.
            /\ pc' = [pc EXCEPT ![c] = "ok"]
            /\ result' = [result EXCEPT ![c] = "reply"]
            /\ UNCHANGED <<owners, replies, claim>>
       ELSE IF claim = 1
       THEN
            \* A live durable claim exists: join the one turn.
            /\ pc' = [pc EXCEPT ![c] = "awaiting"]
            /\ result' = [result EXCEPT ![c] = "waiting"]
            /\ UNCHANGED <<owners, replies, claim>>
       ELSE IF owners > 0
       THEN
            \* Conservative recovery abstraction: the coalescing cache was lost but the
            \* durable owner row remains. The database guard must reject a duplicate append.
            /\ IF UniqueOwner
               THEN
                    /\ pc' = [pc EXCEPT ![c] = "db_error"]
                    /\ result' = [result EXCEPT ![c] = "db_error"]
                    /\ UNCHANGED <<owners, replies, claim>>
               ELSE
                    /\ owners' = owners + 1
                    /\ claim' = 1
                    /\ pc' = [pc EXCEPT ![c] = "awaiting"]
                    /\ result' = [result EXCEPT ![c] = "waiting"]
                    /\ UNCHANGED replies
       ELSE
            \* Claim first, then make the owner's input durable before inference starts.
            /\ claim' = 1
            /\ owners' = owners + 1
            /\ pc' = [pc EXCEPT ![c] = "awaiting"]
            /\ result' = [result EXCEPT ![c] = "waiting"]
            /\ UNCHANGED replies
    /\ UNCHANGED <<idemRecorded, failures>>

\* Negative-proof-only action: a restart loses the in-memory coalescing cache while the
\* durable owner row remains. Baseline configs disable it (AllowClaimLoss = FALSE).
ClaimLost(c) ==
    /\ AllowClaimLoss
    /\ pc[c] = "awaiting"
    /\ claim = 1
    /\ claim' = 0
    /\ UNCHANGED <<pc, attempts, result, owners, replies, idemRecorded, failures>>

\* The reply and its completion record commit atomically. A second coalesced client sees
\* the recorded reply and returns it without appending a second agent row.
ProviderSucceeds(c) ==
    /\ pc[c] = "awaiting"
    /\ IF idemRecorded
       THEN
            /\ pc' = [pc EXCEPT ![c] = "ok"]
            /\ result' = [result EXCEPT ![c] = "reply"]
            /\ UNCHANGED <<replies, idemRecorded>>
       ELSE
            /\ idemRecorded' = TRUE
            /\ replies' = replies + 1
            /\ pc' = [pc EXCEPT ![c] = "ok"]
            /\ result' = [result EXCEPT ![c] = "reply"]
    /\ UNCHANGED <<attempts, owners, claim, failures>>

\* A provider failure leaves the claim and owner row in place. A same-id retry is allowed.
ProviderFails(c) ==
    /\ pc[c] = "awaiting"
    /\ failures < MaxFailures
    /\ failures' = failures + 1
    /\ pc' = [pc EXCEPT ![c] = "provider_error"]
    /\ result' = [result EXCEPT ![c] = "provider_error"]
    /\ UNCHANGED <<attempts, owners, replies, claim, idemRecorded>>

Next == \E c \in Clients: Request(c) \/ ClaimLost(c) \/ ProviderSucceeds(c) \/ ProviderFails(c)

SafetySpec == Init /\ [][Next]_vars

\* Fair attempt scheduling and eventual provider response. A provider failure can still
\* win the race before ProviderSucceeds, as in the real system.
Spec ==
    /\ SafetySpec
    /\ \A c \in Clients: WF_vars(Request(c)) /\ WF_vars(ProviderSucceeds(c))

TypeOK ==
    /\ pc \in [Clients -> PcStates]
    /\ attempts \in [Clients -> 0..MaxAttempts]
    /\ result \in [Clients -> Results]
    /\ owners \in 0..(Cardinality(Clients) * MaxAttempts)
    /\ replies \in 0..(Cardinality(Clients) * MaxAttempts)
    /\ claim \in 0..1
    /\ idemRecorded \in BOOLEAN
    /\ failures \in 0..MaxFailures

\* One InputId must not create duplicate chat turns. This passes with the real unique
\* owner-entry guard and must fail in the broken-no-owner-unique model.
LedgerAtMostOnce == owners <= 1 /\ replies <= 1

\* Under the configured fairness and fault bounds, every request returns the one
\* recorded reply. The durable claim/coalescing semantics make retry and concurrent
\* same-id attempts converge; a provider failure is still allowed to happen first.
EventuallyAllSucceed == <>(\A c \in Clients: pc[c] = "ok" /\ result[c] = "reply")
====
