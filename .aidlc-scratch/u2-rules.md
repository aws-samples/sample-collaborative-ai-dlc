# Business Rules — u2-notification-store-list-update

These are the business rules of the Unit `u2-notification-store-list-update`: the listing, the read update and the delivery update of the notification store, the rule for the records of a deleted user, and what the Unit has to prove. The scope comes from `unit-of-work` and `unit-of-work-story-map`. Each rule names the requirement of `requirements` it comes from; the acceptance criteria are those of `stories`. The component that owns the behaviour is `notification-store` in `components`, and the promises to later callers are contract C5 in `contract-summary`. The entities are in `u2-notification-store-list-update-entities`.

The rules of U1 (`u1-notification-store-core-rules`, BR1.1 to BR9.5) stay in force and are not repeated. Where a rule here says "U1 BR4.4", it means the rule with that ID in the rules of U1. The rule IDs of this Unit start at BR21 so that they cannot be mistaken for rules of U1 (BR1 to BR9) or of `u3-notification-table-ttl` (BR31 to BR35).

## Basis of this design

The person confirmed a summary of this design at the checkpoint of this stage. The text of that summary was not available when these artifacts were written. The rules were rebuilt from the artifacts named above, the functional design of U1 and the code of U1. If a rule differs from the confirmed summary, the confirmed summary is the reference and the difference should be raised at the gate of this stage.

## Source of truth

```yaml
unit: u2-notification-store-list-update
stage: functional-design
rules:
  # Group 21 — Listing: selection, order and pages
  - id: BR21.1
    statement: 'A listing reads only the records kept under the recipient key given in the call.'
    category: constraint
    applies_to: [ENT-202, ENT-001]
    trigger: 'Every listing call.'
    logic: 'One query on the partition of that recipient key. No lookup entry is read. No other partition is read.'
    violation: 'A record of another recipient could be returned. The design is wrong; there is no runtime outcome for this.'
    source: [FR4.1, FR2.4, NFR2]
  - id: BR21.2
    statement: 'A page holds only supported, unexpired records of the recipient, in the form that get returns.'
    category: constraint
    applies_to: [ENT-203, ENT-001]
    trigger: 'Every item the listing examines.'
    logic: 'An item is returned when the record model accepts it as a supported record and it is not expired under U1 BR4.4. It is returned as the record model returns a record: every stored attribute except the two key attributes, display content unchanged.'
    violation: 'The item is passed over (BR21.5).'
    source: [FR4.1, FR1.3, FR1.5]
  - id: BR21.3
    statement: 'Records are returned newest first, in an order that never changes.'
    category: constraint
    applies_to: [ENT-203]
    trigger: 'Every listing call.'
    logic: 'Descending sort value. The sort value is the creation time in milliseconds times 1000 plus the slot (U1), it is unique within a recipient and no update changes it. Records with the identical creation time are ordered by slot, highest first; that order is arbitrary but always the same.'
    violation: 'Not applicable: the order is a property of the stored keys.'
    source: [FR4.1]
  - id: BR21.4
    statement: 'A page holds at most pageSize records, and a page that carries a cursor holds exactly pageSize records.'
    category: constraint
    applies_to: [ENT-203]
    trigger: 'Every listing call.'
    logic: 'The store collects returnable records in order until it has pageSize of them. A page with fewer records is the last page.'
    violation: 'Not applicable.'
    source: [FR4.2]
  - id: BR21.5
    statement: 'Expired items and unsupported items are passed over; they never end a listing call early.'
    category: policy
    applies_to: [ENT-001]
    trigger: 'The listing meets an item that BR21.2 does not allow on a page.'
    logic: 'The item is not returned, not counted towards pageSize, not changed and not reported as an error. The store reads on, with further storage reads if needed, until the page is decided (BR21.6) or the walk ends (BR21.7, BR21.8).'
    violation: 'Not applicable.'
    source: [FR4.3, FR1.5]
  - id: BR21.6
    statement: 'A cursor is returned only when one more returnable record was found after the page was full.'
    category: calculation
    applies_to: [ENT-203, ENT-201]
    trigger: 'The page holds pageSize records.'
    logic: 'The store reads on until it finds one further returnable record or the walk ends. If it finds one, the page carries a cursor whose position is the sort value of the last record on the page; the further record is not returned in this call. If the walk ends first, the page carries no cursor and is the last page.'
    violation: 'Not applicable.'
    source: [FR4.2]
  - id: BR21.7
    statement: 'A recipient with no returnable record gets an empty page and no cursor.'
    category: policy
    applies_to: [ENT-203]
    trigger: 'The walk ends without a returnable record, or the recipient key is not a usable recipient key.'
    logic: 'The result is a page with zero records and no cursor. It is a normal result, not an error and not a not-found result. For a value that is not a usable recipient key (not text, empty, too long, or in the reserved key space of the store) the store makes no storage request, as get does in U1.'
    violation: 'Not applicable.'
    source: [FR4.1, FR1.4]
  - id: BR21.8
    statement: 'The walk ends at the first supported record that the current retention period alone makes expired.'
    category: calculation
    applies_to: [ENT-001, ENT-004]
    trigger: 'The listing examines a supported record whose creation time plus the current retention period is not later than the clock reading of the call.'
    logic: 'Every record after it in the order is older, so the same part of the expiry rule (U1 BR4.4) makes each of them expired. The store stops reading. The store takes the value from the record model; it does not compute an expiry of its own.'
    violation: 'Not applicable. Without this rule the result is the same but the last page of every walk reads every hidden record that is still stored.'
    source: [FR5.2, NFR2]
  - id: BR21.9
    statement: 'Walking all pages returns each unexpired record exactly once.'
    category: constraint
    applies_to: [ENT-203, ENT-201]
    trigger: 'A caller calls the listing again with the cursor of the previous page until a page carries no cursor.'
    logic: 'Each page starts strictly below the position of its cursor, so no record is returned twice in any case. When nothing is written between the calls, every unexpired record is returned exactly once. When records are created during the walk, a record that existed and stayed unexpired for the whole walk is still returned exactly once; a record created during the walk may be absent from it.'
    violation: 'Not applicable.'
    source: [FR4.2, FR4.3]
  - id: BR21.10
    statement: 'A listing call reads the retention period once and the clock once, and uses both for every item of that call.'
    category: constraint
    applies_to: [ENT-004]
    trigger: 'Every listing call that passed validation and has a usable recipient key.'
    logic: 'The retention period is read first, then the clock, as in U1 BR4.6. A following call reads both again. Nothing is cached between calls.'
    violation: 'If the period cannot be read or used, the call fails with a storage failure (BR27.3).'
    source: [FR5.2, FR5.3]
  - id: BR21.11
    statement: 'A listing shows the current stored state and writes nothing.'
    category: constraint
    applies_to: [ENT-001]
    trigger: 'Every listing call.'
    logic: 'A create or an update of that recipient that completed before the listing started is visible in it. The listing changes no item, including the items it passes over.'
    violation: 'Not applicable.'
    source: [FR4.1, FR1.5]

  # Group 22 — Listing input and cursor
  - id: BR22.1
    statement: 'The page size and the cursor are checked before any storage request, and a failed check returns no data.'
    category: validation
    applies_to: [ENT-202]
    trigger: 'Every listing call.'
    logic: 'The page size is checked first, then the cursor. The first failed check ends the call with a validation error. No retention read, no clock reading and no query happens before both checks pass.'
    violation: 'Validation error naming the field (pageSize or cursor) and a reason token (BR27.2).'
    source: [FR4.4]
  - id: BR22.2
    statement: 'The page size is a whole number from 1 to 100 and has no default.'
    category: validation
    applies_to: [ENT-202]
    trigger: 'Every listing call.'
    logic: 'Absent: reason required. Not a number: reason invalid_type. A number that is not whole (2.5, not-a-number, infinite): reason not_integer. A whole number below 1 or above 100: reason out_of_range. 100 is the documented maximum.'
    violation: 'Validation error on pageSize.'
    source: [FR4.4]
  - id: BR22.3
    statement: 'The cursor is optional; without it the listing starts at the newest record.'
    category: policy
    applies_to: [ENT-202, ENT-201]
    trigger: 'A listing call without a cursor.'
    logic: 'Absent means not supplied. An empty text is not absent; it is a cursor the store did not issue (BR22.6).'
    violation: 'Not applicable.'
    source: [FR4.2]
  - id: BR22.4
    statement: 'A cursor holds a format version, a position and a binding to one recipient key, and nothing else.'
    category: constraint
    applies_to: [ENT-201]
    trigger: 'The store issues a cursor (BR21.6).'
    logic: 'The version is 1. The position is the sort value of the last record on the page. The binding is a one-way digest of the recipient key of the call. The cursor holds no display content, no recipient key in clear and no notification ID.'
    violation: 'Not applicable.'
    source: [FR4.2, NFR5]
  - id: BR22.5
    statement: 'A cursor is URL-safe text of at most 256 characters, and equal content always gives the same text.'
    category: constraint
    applies_to: [ENT-201]
    trigger: 'The store issues a cursor.'
    logic: 'Callers pass the text back unchanged and do not read it. Its inner layout is not part of the contract.'
    violation: 'Not applicable.'
    source: [FR4.2]
  - id: BR22.6
    statement: 'A cursor is accepted only when it is one the store could have issued for the recipient key of the call.'
    category: validation
    applies_to: [ENT-201, ENT-202]
    trigger: 'A listing call with a cursor.'
    logic: 'Accepted when all of these hold: it is text; it has at most 256 characters; it can be decoded; its version is 1; its position is a whole number from 0 to the largest sort value the record model can produce; its binding equals the binding built from the recipient key of the call; and encoding the decoded content again gives exactly the same text. A value that is not text: reason invalid_type. Every other failure: reason not_issued.'
    violation: 'Validation error on cursor. No record is returned.'
    source: [FR4.4]
  - id: BR22.7
    statement: 'A cursor issued for one recipient is refused in a listing for another recipient.'
    category: authorization
    applies_to: [ENT-201, ENT-003]
    trigger: 'A listing call for recipient B with a cursor issued for recipient A.'
    logic: 'The binding does not match (BR22.6), so the call fails with reason not_issued before any storage request. The reason is the same as for a malformed cursor, so the error does not say why it was refused. No record of A and no record of B is returned.'
    violation: 'Validation error on cursor.'
    source: [FR4.4, FR2.4]
  - id: BR22.8
    statement: 'Keeping recipients apart does not depend on the cursor, and the cursor needs no secret.'
    category: authorization
    applies_to: [ENT-201]
    trigger: 'Any listing call.'
    logic: 'A listing reads only the partition of the recipient key of the call (BR21.1). The cursor only selects a position inside that partition. A text built outside the store that passes every check of BR22.6 is treated as an issued cursor and gives a correct listing from that position for that same recipient; it gives access to nothing else. The store therefore holds no key or secret for cursors.'
    violation: 'Not applicable.'
    source: [FR4.4, FR2.4]
  - id: BR22.9
    statement: 'A cursor does not expire and does not need the record at its position to exist.'
    category: policy
    applies_to: [ENT-201]
    trigger: 'A listing call with an accepted cursor.'
    logic: 'The page starts strictly below the position, whether or not a record still has that sort value. A page read with a cursor can be empty when the remaining records expired or were removed after the cursor was issued; that page carries no cursor.'
    violation: 'Not applicable.'
    source: [FR4.2, FR4.3]

  # Group 23 — Read update
  - id: BR23.1
    statement: 'The read update finds the notification by recipient key and notification ID, with key reads only.'
    category: constraint
    applies_to: [ENT-206, ENT-001, ENT-002]
    trigger: 'Every read update with usable input.'
    logic: 'The retention period is read, then the clock, then the lookup entry and the record by key, exactly as get does in U1. No query and no scan is used.'
    violation: 'Not applicable.'
    source: [FR7.1, NFR2]
  - id: BR23.2
    statement: 'A read update with an unusable recipient key or notification ID gives not-found without a storage request.'
    category: validation
    applies_to: [ENT-206]
    trigger: 'The recipient key is not a usable recipient key, or the notification ID is not a notification ID as U1 defines it.'
    logic: 'Such a value can name no stored notification. The result is not-found, as for get in U1. The read update has no validation error.'
    violation: 'Not-found result.'
    source: [FR7.2]
  - id: BR23.3
    statement: 'A read update for a notification that this recipient does not have gives not-found, and creates and changes nothing.'
    category: policy
    applies_to: [ENT-001, ENT-002]
    trigger: 'The notification ID was never issued, belongs to another recipient, is expired, is stored in an unsupported form, or its record is missing.'
    logic: 'The recipient key is part of the lookup key (U1), so the ID of another recipient finds nothing. In every one of these cases no write is sent.'
    violation: 'Not-found result. The table holds the same items as before.'
    source: [FR7.2, FR7.3, FR1.5]
  - id: BR23.4
    statement: 'Marking an unread notification read records the read time once.'
    category: calculation
    applies_to: [ENT-001]
    trigger: 'A read update finds an active record without a read time.'
    logic: 'readAt is set to the clock reading of the call, a whole number of milliseconds. The returned record is read, with that read time.'
    violation: 'Not applicable.'
    source: [FR7.1]
  - id: BR23.5
    statement: 'Marking a read notification read again changes nothing.'
    category: policy
    applies_to: [ENT-001]
    trigger: 'A read update finds an active record that has a read time.'
    logic: 'No write is sent. The record is returned with the read time it already has.'
    violation: 'Not applicable.'
    source: [FR7.1]
  - id: BR23.6
    statement: 'The write of the read time is conditional and can never create an item.'
    category: constraint
    applies_to: [ENT-001]
    trigger: 'The write of BR23.4.'
    logic: 'The write is applied only if the item at that key still holds this notification ID and has no read time. If the item is gone, the write is refused and nothing is stored.'
    violation: 'The write is refused; BR23.7 applies.'
    source: [FR7.1, FR7.2]
  - id: BR23.7
    statement: 'When the conditional write is refused, the store reads the record once more and answers from what it finds.'
    category: policy
    applies_to: [ENT-001]
    trigger: 'The condition of BR23.6 was not met.'
    logic: 'One key read of the record. If it is still this notification, supported and has a read time, another call marked it first: the record is returned with that first read time. In every other case the result is not-found. The refusal is not a storage failure.'
    violation: 'Not applicable.'
    source: [FR7.1, FR7.2]
  - id: BR23.8
    statement: 'A read update changes the read time of one record and nothing else.'
    category: constraint
    applies_to: [ENT-001, ENT-002]
    trigger: 'Every read update that writes.'
    logic: 'No other attribute of the record, no lookup entry and no other item is written. The record of another recipient for the same source event is a different item under a different key and is not touched.'
    violation: 'Not applicable.'
    source: [FR7.3, FR2.4, FR5.5]
  - id: BR23.9
    statement: 'The read update returns the record as it is stored after the update.'
    category: constraint
    applies_to: [ENT-001]
    trigger: 'A read update that wrote.'
    logic: 'The result is the state that the write itself reports, not a copy put together from the earlier read. A delivery outcome recorded between the read and the write is therefore in the result.'
    violation: 'Not applicable.'
    source: [FR7.1, FR7.7]
  - id: BR23.10
    statement: 'A read update is safe to repeat, and there is no operation that makes a notification unread.'
    category: policy
    applies_to: [ENT-001]
    trigger: 'A caller repeats a read update, for example after a storage failure.'
    logic: 'If the first call wrote, the repeat finds the read time and changes nothing (BR23.5). If it did not, the repeat writes it. A read time is never changed or removed.'
    violation: 'Not applicable.'
    source: [FR7.1]

  # Group 24 — Delivery update
  - id: BR24.1
    statement: 'The channel and the outcome of a delivery update are checked before any storage request.'
    category: validation
    applies_to: [ENT-205]
    trigger: 'Every delivery update.'
    logic: 'The channel is checked first, then the outcome. The first failed check ends the call with a validation error, also when the recipient key or the notification ID is unusable.'
    violation: 'Validation error naming the field (channel, outcome or status) and a reason token (BR27.2).'
    source: [FR7.4, NFR6]
  - id: BR24.2
    statement: 'A channel name is 1 to 64 characters: lower-case letters, digits, hyphen and underscore, starting with a letter.'
    category: validation
    applies_to: [ENT-205, ENT-204]
    trigger: 'Every delivery update.'
    logic: 'Absent or empty: reason required. Not text: reason invalid_type. More than 64 characters: reason too_long. Another character, or a first character that is not a letter: reason not_allowed. The store keeps no list of channels; any name of this form is a channel.'
    violation: 'Validation error on channel.'
    source: [FR7.4]
  - id: BR24.3
    statement: 'An outcome is a map with exactly one field, status, whose value is sent or failed.'
    category: validation
    applies_to: [ENT-205, ENT-204]
    trigger: 'Every delivery update.'
    logic: 'Outcome absent: field outcome, reason required. Outcome not a map: field outcome, reason invalid_type. A field other than status: field outcome, reason unknown_field. Status absent: field status, reason required. Status not text: field status, reason invalid_type. Status text other than sent or failed: field status, reason not_allowed.'
    violation: 'Validation error on outcome or status.'
    source: [FR7.4, NFR5]
  - id: BR24.4
    statement: 'A delivery update finds the notification as the read update does, and gives not-found in the same cases.'
    category: policy
    applies_to: [ENT-205, ENT-001, ENT-002]
    trigger: 'Every delivery update that passed BR24.1.'
    logic: 'An unusable recipient key or notification ID: not-found without a storage request. Otherwise retention read, clock, lookup entry and record by key. Never issued, another recipient, expired, unsupported form or missing record: not-found, and no write is sent.'
    violation: 'Not-found result. The table holds the same items as before.'
    source: [FR7.6, FR1.5]
  - id: BR24.5
    statement: 'A delivery update records the status and the time of the outcome for the channel.'
    category: calculation
    applies_to: [ENT-204]
    trigger: 'A delivery update finds an active record.'
    logic: 'The entry of the channel becomes: status as supplied, updatedAt equal to the clock reading of the call. Nothing else is recorded for an attempt.'
    violation: 'Not applicable.'
    source: [FR7.4]
  - id: BR24.6
    statement: 'A delivery update writes the entry of one channel and nothing else.'
    category: constraint
    applies_to: [ENT-204, ENT-001]
    trigger: 'Every delivery update that writes.'
    logic: 'The read time, the entries of other channels, the notification ID and every other attribute stay as they are. No lookup entry and no other item is written.'
    violation: 'Not applicable.'
    source: [FR7.4, FR1.2]
  - id: BR24.7
    statement: 'A repeated delivery update for a channel replaces the entry of that channel: the last recorded outcome stays.'
    category: policy
    applies_to: [ENT-204]
    trigger: 'A delivery update for a channel that already has an entry.'
    logic: 'Status and updatedAt are replaced. No history and no count of attempts is kept. Any status may follow any status: failed after sent and sent after failed are both recorded as given.'
    violation: 'Not applicable.'
    source: [FR7.4, FR7.5]
  - id: BR24.8
    statement: 'A recorded failure, once or many times, leaves the notification stored, retrievable and listed.'
    category: policy
    applies_to: [ENT-204, ENT-001]
    trigger: 'A delivery update with status failed.'
    logic: 'The status of a channel has no effect on get, on the listing, on the read state or on the expiry. Get and the listing return the notification with the failure in the entry of that channel.'
    violation: 'Not applicable.'
    source: [FR7.5]
  - id: BR24.9
    statement: 'The write of a delivery entry is conditional and can never create an item.'
    category: constraint
    applies_to: [ENT-001]
    trigger: 'The write of BR24.5.'
    logic: 'The write is applied only if the item at that key still holds this notification ID. If the item is gone, the write is refused, nothing is stored and the result is not-found. The refusal is not a storage failure.'
    violation: 'Not-found result.'
    source: [FR7.6]
  - id: BR24.10
    statement: 'The delivery update returns the record as it is stored after the update.'
    category: constraint
    applies_to: [ENT-001]
    trigger: 'A delivery update that wrote.'
    logic: 'The result holds the outcome for the channel and is the state that the write itself reports. A read time set between the read and the write is therefore in the result.'
    violation: 'Not applicable.'
    source: [FR7.4, FR7.7]
  - id: BR24.11
    statement: 'A delivery update is safe to repeat after a storage failure.'
    category: policy
    applies_to: [ENT-204]
    trigger: 'A caller repeats the same delivery update.'
    logic: 'The repeat records the same status again; only updatedAt moves to the later clock reading (BR24.7).'
    violation: 'Not applicable.'
    source: [FR7.4]

  # Group 25 — Independence and concurrency
  - id: BR25.1
    statement: 'The read update and the delivery update write different parts of the record, and neither writes back a whole record.'
    category: constraint
    applies_to: [ENT-001, ENT-204]
    trigger: 'Every update.'
    logic: 'The read update writes readAt only. The delivery update writes the entry of one channel only. Each is one write of that part, with its condition; no update reads a record and stores it again.'
    violation: 'Not applicable.'
    source: [FR7.1, FR7.4, FR7.7]
  - id: BR25.2
    statement: 'A read update and a delivery update made at the same time are both kept.'
    category: constraint
    applies_to: [ENT-001]
    trigger: 'The two updates run concurrently on one notification.'
    logic: 'Whatever order the writes are applied in, the stored record afterwards is read and holds the outcome for the channel (BR25.1).'
    violation: 'Not applicable.'
    source: [FR7.7]
  - id: BR25.3
    statement: 'Delivery updates made at the same time for different channels are all kept; for the same channel the one applied last stays.'
    category: policy
    applies_to: [ENT-204]
    trigger: 'Two or more delivery updates run concurrently on one notification.'
    logic: 'Different channels are different entries (BR24.6). For one channel the entry is replaced as a whole (BR24.7).'
    violation: 'Not applicable.'
    source: [FR7.4, FR7.7]
  - id: BR25.4
    statement: 'Read updates made at the same time record one read time, and every call returns it.'
    category: policy
    applies_to: [ENT-001]
    trigger: 'Two or more read updates run concurrently on one unread notification.'
    logic: 'One conditional write succeeds (BR23.6). Each other call is refused, reads the record again and returns it with the read time of the call that succeeded (BR23.7).'
    violation: 'Not applicable.'
    source: [FR7.1]
  - id: BR25.5
    statement: 'No update changes the identity, the place in the order or the expiry of a notification.'
    category: constraint
    applies_to: [ENT-001, ENT-002]
    trigger: 'Every update.'
    logic: 'The notification ID, the key and sort value, the lookup entry, expiresAt and ttl are never written by this Unit. So the ID is the same after any number of updates, the order of a listing does not move, and a replay of the source event (U1 BR2 group) finds the stored record and returns it unchanged, still read.'
    violation: 'Not applicable.'
    source: [FR1.2, FR2.2, FR5.5]

  # Group 26 — Expiry, unsupported items and recipients
  - id: BR26.1
    statement: 'The listing and both updates use the expiry rule of U1, through the record model.'
    category: constraint
    applies_to: [ENT-001, ENT-004]
    trigger: 'Every item an operation of this Unit examines.'
    logic: 'A record is expired when the clock reading of the call is at or after the earlier of its stored expiry and its creation time plus the current retention period (U1 BR4.4). One millisecond before that instant the listing includes the record and both updates find it.'
    violation: 'Not applicable.'
    source: [FR5.2]
  - id: BR26.2
    statement: 'An expired record that is still stored is omitted by the listing and not found by both updates, and is left unchanged.'
    category: policy
    applies_to: [ENT-001]
    trigger: 'The clock reading of the call is at or after the expiry instant of the record.'
    logic: 'The listing passes over it (BR21.5). The read update and the delivery update return not-found and send no write (BR23.3, BR24.4).'
    violation: 'Not-found result for the updates.'
    source: [FR5.2, FR7.2, FR7.6]
  - id: BR26.3
    statement: 'A change of the retention period takes effect at the next call of every operation of this Unit.'
    category: policy
    applies_to: [ENT-004]
    trigger: 'The retention period was changed.'
    logic: 'Each listing, read update and delivery update reads the period once at its start and keeps no copy afterwards (U1 BR4.6). A shorter period hides records from the next listing and the next update. No operation of this Unit rewrites a stored expiry.'
    violation: 'Not applicable.'
    source: [FR5.3, FR5.5]
  - id: BR26.4
    statement: 'An item that is not a supported record is ignored and left unchanged.'
    category: policy
    applies_to: [ENT-001, ENT-002]
    trigger: 'An operation of this Unit meets an item that the record model does not accept (U1 BR6.1, BR6.2).'
    logic: 'The listing passes over it and returns the valid records around it, with no error. An update that addresses it returns not-found and sends no write.'
    violation: 'Not-found result for the updates.'
    source: [FR1.5]
  - id: BR26.5
    statement: 'Every operation of this Unit treats the recipient key as opaque text and does not check that the recipient exists.'
    category: policy
    applies_to: [ENT-003]
    trigger: 'Every call.'
    logic: 'Any usable recipient key, personal or of another kind, is handled in the same way. The store does not read its kind and does not look up an account or a membership.'
    violation: 'Not applicable.'
    source: [FR1.4]
  - id: BR26.6
    statement: 'An operation made for one recipient reads and writes only items of that recipient.'
    category: authorization
    applies_to: [ENT-001, ENT-002, ENT-003]
    trigger: 'Every call.'
    logic: 'The listing reads one partition (BR21.1). The updates reach a record only through the lookup entry whose key holds the recipient key of the call (BR23.3, BR24.4). A call for recipient B with a notification ID of recipient A gives not-found, leaves the record of A as it is and creates nothing for B.'
    violation: 'Not-found result.'
    source: [FR2.4, FR7.3, FR7.6]
  - id: BR26.7
    statement: 'This Unit builds no key, compares no record version and computes no expiry itself.'
    category: constraint
    applies_to: [ENT-001, ENT-002]
    trigger: 'Design and code of this Unit.'
    logic: 'Keys, the test for a supported item, the expiry rule and the returned form of a record come from the record model of U1 (contract C1 of contract-summary). The cursor is the only encoding this Unit owns.'
    violation: 'A second definition of a rule of U1 would let the two drift apart. It is a review finding.'
    source: [FR1.5, FR5.2]

  # Group 27 — Outcomes, errors and privacy
  - id: BR27.1
    statement: 'Every operation of this Unit ends in one of the three outcome kinds of the store, and adds no fourth.'
    category: constraint
    applies_to: [ENT-203]
    trigger: 'Every call.'
    logic: 'Listing: a page, a validation error or a storage failure. Read update: the record, not-found or a storage failure. Delivery update: the record, not-found, a validation error or a storage failure. Not-found is a returned result, the same empty value as for get; the two errors are thrown and carry the codes of U1.'
    violation: 'Not applicable.'
    source: [NFR6]
  - id: BR27.2
    statement: 'A validation error carries the code of U1, a field name and a reason token, so that a caller never has to read the message.'
    category: constraint
    applies_to: [ENT-202, ENT-205]
    trigger: 'A check of BR22.1 to BR22.7 or BR24.1 to BR24.3 fails.'
    logic: 'Fields: pageSize, cursor, channel, outcome, status. Reason tokens of U1 that are reused: required, invalid_type, too_long, unknown_field, not_integer, out_of_range. Reason tokens this Unit adds: not_issued (cursor) and not_allowed (channel, status).'
    violation: 'Not applicable.'
    source: [NFR6, FR4.4]
  - id: BR27.3
    statement: 'A storage failure in any operation of this Unit is thrown to the caller and is never reported as a page, a record or not-found.'
    category: policy
    applies_to: [ENT-001]
    trigger: 'A storage request fails for a reason other than the expected refusal of a conditional write, or the retention period or the clock cannot be read or used.'
    logic: 'The error carries the storage-failure code of U1, the underlying cause and the operation name: list, markRead or recordDelivery (readRetention when the period could not be read). The store does not retry and does not swallow it.'
    violation: 'Storage failure.'
    source: [NFR6]
  - id: BR27.4
    statement: 'A listing that fails returns no part of a page.'
    category: policy
    applies_to: [ENT-203]
    trigger: 'A storage failure after the listing has already collected records.'
    logic: 'The call fails as a whole. The caller repeats it with the same page size and cursor; a listing writes nothing, so the repeat is safe.'
    violation: 'Storage failure.'
    source: [NFR6, FR4.2]
  - id: BR27.5
    statement: 'The operations of this Unit write no log line, and their errors hold no value the caller supplied.'
    category: constraint
    applies_to: [ENT-001]
    trigger: 'Every call, including a failed validation and a storage failure.'
    logic: 'An error message is fixed text plus a field name and a reason token, or an operation name. It never holds display content, a cursor, a recipient key, a channel name or a status text. The cause attached to a storage failure is what storage reported.'
    violation: 'Not applicable.'
    source: [NFR5]
  - id: BR27.6
    statement: 'Neither the cursor nor a delivery entry can hold free text.'
    category: constraint
    applies_to: [ENT-201, ENT-204]
    trigger: 'Design of the cursor and of the delivery outcome.'
    logic: 'A cursor holds a version, a number and a digest (BR22.4). A delivery outcome holds one status from a closed set and is refused when it carries any other field (BR24.3). Names and excerpts therefore stay in the display content of the record only.'
    violation: 'Not applicable.'
    source: [NFR5]

  # Group 28 — Access efficiency and boundaries
  - id: BR28.1
    statement: 'No operation of this Unit sends a scan.'
    category: constraint
    applies_to: [ENT-001]
    trigger: 'Every call.'
    logic: 'The listing uses a query on one partition. The updates use key reads and one conditional write.'
    violation: 'A scan is a defect; the check of BR29.10 fails.'
    source: [NFR2]
  - id: BR28.2
    statement: 'The number of storage requests of an update does not depend on how many notifications the recipient has.'
    category: constraint
    applies_to: [ENT-001]
    trigger: 'Every read update and delivery update.'
    logic: 'Read update: one retention read, at most two key reads, at most one conditional write and, only when that write is refused, one more key read. Delivery update: one retention read, at most two key reads and at most one conditional write. No request in these lists depends on the size of the partition.'
    violation: 'The check of BR29.11 fails.'
    source: [NFR2]
  - id: BR28.3
    statement: 'The cost of a listing call depends on the page size and on the items it has to pass over, not on the records behind the retention horizon.'
    category: constraint
    applies_to: [ENT-001]
    trigger: 'Every listing call.'
    logic: 'One retention read, then as many storage reads of the query as are needed to decide the page (BR21.5, BR21.6). Each storage read asks for a bounded number of items. The walk stops at the retention horizon (BR21.8). NFR2 sets a flat request count for create, get and update; it sets none for the listing.'
    violation: 'Not applicable.'
    source: [NFR2]
  - id: BR28.4
    statement: 'The code of this Unit lives in the store module of U1 or in a new file with the same name prefix, and adds no environment variable.'
    category: constraint
    applies_to: [ENT-001]
    trigger: 'Code generation of this Unit.'
    logic: 'No file name starts with notification-events. No variable name starts with NOTIFICATION_EVENT. The operations are added to the store factory of U1, with the same injected storage client, clock and retention reader.'
    violation: 'A review finding.'
    source: [NFR4]
  - id: BR28.5
    statement: 'This Unit switches nothing on.'
    category: constraint
    applies_to: [ENT-001]
    trigger: 'The change set of this Unit.'
    logic: 'It adds no API route, changes no file of the user interface, adds no infrastructure, and no existing request path or event handler calls the listing or an update.'
    violation: 'A review finding.'
    source: [NFR4]
  - id: BR28.6
    statement: 'The code of this Unit imports neither the outbound event feed nor the user deletion service, and neither imports it.'
    category: constraint
    applies_to: [ENT-001]
    trigger: 'Code generation of this Unit.'
    logic: 'The only file that loads both the store and the user deletion service is the regression test of BR29.5. The code stays inside the shared library and imports no workspace.'
    violation: 'The module-boundary check fails.'
    source: [NFR4, FR8.1]
  - id: BR28.7
    statement: 'This Unit changes no behaviour that U1 owns.'
    category: constraint
    applies_to: [ENT-001, ENT-002, ENT-004]
    trigger: 'Design and code of this Unit.'
    logic: 'Create, get, the record model and the retention setting behave as before. If the listing or an update turns out to need a change there, it is raised as a change to the contracts of contract-summary and not made as a local edit.'
    violation: 'A review finding.'
    source: [FR2.2, FR3.1]

  # Group 29 — Deleted users, verification and documentation
  - id: BR29.1
    statement: 'Nothing in this change deletes a notification record: the store has no delete operation and user deletion does not touch the notification table.'
    category: policy
    applies_to: [ENT-001, ENT-002]
    trigger: 'A user is deleted, by an admin or by the cleanup run.'
    logic: 'The records kept under the personal recipient key of that user and their lookup entries stay stored with every attribute unchanged.'
    violation: 'The regression test of BR29.5 fails.'
    source: [FR8.1]
  - id: BR29.2
    statement: 'The user deletion service is not changed by this Unit and has no dependency on the store.'
    category: constraint
    applies_to: [ENT-001]
    trigger: 'The change set of this Unit.'
    logic: 'No line of the user deletion service changes. This holds for both of its paths: the deletion of a user and the cleanup of the access of a user who no longer exists.'
    violation: 'A review finding.'
    source: [FR8.1]
  - id: BR29.3
    statement: 'The records of a deleted user expire under the same rule as every other record.'
    category: policy
    applies_to: [ENT-001]
    trigger: 'The clock reaches the expiry instant of a record of a deleted user.'
    logic: 'The store does not know that the user is gone (BR26.5). Until the expiry instant the record behaves like any other; from then on get and the listing for that recipient key return none of them (U1 BR4.4, BR26.2).'
    violation: 'Not applicable.'
    source: [FR8.2]
  - id: BR29.4
    statement: 'The time-to-live value of a record of a deleted user is the value set at creation.'
    category: constraint
    applies_to: [ENT-001]
    trigger: 'A user is deleted.'
    logic: 'Neither the deletion nor any operation of this Unit writes ttl or expiresAt (BR25.5, U1 BR4.5). Physical deletion therefore happens on the schedule set when the record was created.'
    violation: 'The regression test of BR29.5 fails.'
    source: [FR8.2, FR5.5]
  - id: BR29.5
    statement: 'A regression test proves that both paths of the user deletion service leave the notification records of the user stored and unchanged.'
    category: validation
    applies_to: [ENT-001, ENT-002]
    trigger: 'The test suite of this Unit.'
    logic: 'Given a user with two notification records: once the deletion of that user has run, and separately once the cleanup path has removed the access of that user, both records and both lookup entries are compared attribute by attribute with their state before, including ttl, and no request of the service named the notification table. The same test then moves the clock to the expiry instant and checks that get and the listing return none of them.'
    violation: 'The test fails and the change does not merge.'
    source: [FR8.1, FR8.2, NFR7]
  - id: BR29.6
    statement: 'The data-model document states the rule for the records of a deleted user and the longest time such a record can remain.'
    category: policy
    applies_to: [ENT-001]
    trigger: 'Documentation of this Unit.'
    logic: 'One paragraph in the section on the notification store says: notification records of a deleted user are not deleted with the account and are left to expire; they can hold names and excerpts; they remain at most 90 days after their creation plus the delay of time-to-live deletion.'
    violation: 'A review finding.'
    source: [FR8.3]
  - id: BR29.7
    statement: 'The data-model document describes the listing and the two updates.'
    category: policy
    applies_to: [ENT-201, ENT-204]
    trigger: 'Documentation of this Unit.'
    logic: 'It states the maximum page size of 100, that a cursor is opaque and valid only for the recipient it was issued for, the content of a delivery entry and the two statuses, and that a repeated delivery update keeps the last outcome.'
    violation: 'A review finding. Without it the documented maximum that the page-size rule refers to has no place.'
    source: [FR4.4, NFR7]
  - id: BR29.8
    statement: 'The tests of the listing cover order, pages, passed-over items and every refused input.'
    category: validation
    applies_to: [ENT-202, ENT-203, ENT-201]
    trigger: 'The test suite of this Unit.'
    logic: 'At least: two recipients with three records each; two records with the identical creation time read twice; a recipient with no record; seven records with a page size of three; a page size of one; five expired newest records before two unexpired ones; one unsupported item between two valid records; page sizes 0, negative, 2.5 and 101; a cursor the store did not issue; a cursor of one recipient used for another.'
    violation: 'The test fails and the change does not merge.'
    source: [NFR7, FR4.1, FR4.2, FR4.3, FR4.4]
  - id: BR29.9
    statement: 'The tests of the updates cover every not-found case, and the concurrent read and delivery update runs against the local database.'
    category: validation
    applies_to: [ENT-001, ENT-204]
    trigger: 'The test suite of this Unit.'
    logic: 'Read update: first and repeated marking, an ID never issued, an expired record, the ID of another recipient, one source event for two recipients. Delivery update: one channel, two channels, a read record, a repeated failure followed by get and listing, an ID never issued, the ID of another recipient, three outcomes with an unchanged ID. A read update and a delivery update started together against the local database leave the record read and with the outcome. Tests of conditional writes run against the local database.'
    violation: 'The test fails and the change does not merge.'
    source: [NFR7, FR7.7, NFR3]
  - id: BR29.10
    statement: 'A check over the whole storage test suite proves that the store sent no scan.'
    category: validation
    applies_to: [ENT-001]
    trigger: 'The storage test suite, once every operation of U1 and of this Unit has run.'
    logic: 'The requests the store sends in the suite are recorded by kind. The number of scans is zero.'
    violation: 'The check fails and the change does not merge.'
    source: [NFR2]
  - id: BR29.11
    statement: 'A test proves that the request count of the updates is the same for a recipient with 1 record and a recipient with 200 records.'
    category: validation
    applies_to: [ENT-001]
    trigger: 'The test suite of this Unit.'
    logic: 'For each of the two recipients a read update runs with the requests counted; the counts are equal. The same comparison runs for the delivery update. The comparison for create and get belongs to U1.'
    violation: 'The test fails and the change does not merge.'
    source: [NFR2]
  - id: BR29.12
    statement: 'A test captures the log output and the errors of the listing and both updates and finds no display content in them.'
    category: validation
    applies_to: [ENT-001]
    trigger: 'The test suite of this Unit.'
    logic: 'For a record with display content: a listing, a refused page size, a refused cursor, a read update, a delivery update, a refused channel and a storage failure in each operation. The captured text holds none of the display content.'
    violation: 'The test fails and the change does not merge.'
    source: [NFR5]
  - id: BR29.13
    statement: 'The tests of this Unit are written before the code and use an injected clock.'
    category: policy
    applies_to: [ENT-001]
    trigger: 'Code generation of this Unit.'
    logic: 'Each test is seen failing before the behaviour exists. Expiry and read times are driven by the injected clock, never by waiting.'
    violation: 'A review finding.'
    source: [NFR7]
  - id: BR29.14
    statement: 'The repository checks pass for the files of this Unit.'
    category: validation
    applies_to: [ENT-001]
    trigger: 'Build and test of this Unit.'
    logic: 'Lint, format check, secret check, module-boundary check and the backend suite, run by the existing commands. This design can only require them; the result is seen at build and test.'
    violation: 'The check fails and the change does not merge.'
    source: [NFR4, NFR5, NFR7]
```

## Rules summary

| Group | Rules | Subject |
| --- | --- | --- |
| 21 | BR21.1 to BR21.11 | Listing: one partition, supported unexpired records, newest first, pages, passed-over items, when a cursor is returned, the retention horizon |
| 22 | BR22.1 to BR22.9 | Listing input: page size from 1 to 100, the cursor, its content, when it is accepted, another recipient |
| 23 | BR23.1 to BR23.10 | Read update: find by key, not-found cases, read time once, conditional write, nothing else changed |
| 24 | BR24.1 to BR24.11 | Delivery update: channel and outcome, entry per channel, last outcome stays, a failure keeps the notification |
| 25 | BR25.1 to BR25.5 | Independence of the two updates and what happens when calls run at the same time |
| 26 | BR26.1 to BR26.7 | Expiry, unsupported items, opaque recipient keys and recipient isolation in all three operations |
| 27 | BR27.1 to BR27.6 | Outcome kinds, error form, storage failures, privacy |
| 28 | BR28.1 to BR28.7 | No scan, request counts, naming, no wiring, imports, U1 unchanged |
| 29 | BR29.1 to BR29.14 | Records of a deleted user, tests the Unit must add, documentation, repository checks |

Eighty rules in nine groups. By category: 34 constraint, 25 policy, 14 validation, 4 calculation, 3 authorization.

## Notes

- **Decisions that `unit-of-work` and `contract-summary` left to this stage.** The maximum page size is 100 (BR22.2). The delivery statuses are `sent` and `failed` (BR24.3). One status and one time are recorded per attempt (BR24.5). A repeated delivery update replaces the entry of its channel (BR24.7). The cursor is described in BR22.4 to BR22.9.
- **Why no count of attempts.** A count would have to be raised by exactly one per call. A caller that repeats a call after a storage failure cannot know whether the first write was applied, so the count could be one too high, and the update would no longer be safe to repeat. Nothing in `requirements` or `stories` needs a count. With the last outcome only, both updates are safe to repeat (BR23.10, BR24.11).
- **Why an unusable recipient key gives an empty page and not a validation error.** Contract C5 of `contract-summary` names two validation failures for the listing: the page size and the cursor. Get in U1 treats unusable input as "there is nothing here" without a storage request. BR21.7 does the same for the listing, and BR23.2 and BR24.4 for the updates. A cursor given together with an unusable recipient key is refused, because its binding cannot match (BR22.6).
- **BR21.8 adds no behaviour.** It only ends the reading where nothing returnable can follow. It matters after the retention period was shortened: the hidden records stay stored until their original time-to-live value passes (U1 BR4.5), and without this rule the last page of every walk would read all of them.
- **BR22.8 is deliberate.** "A cursor the store did not issue" is checked by form and by binding, not by a signature. A signature would need a secret key for the installation, and it would protect nothing: a cursor cannot move a listing out of the partition of the recipient key of the call.
- **The reason tokens `not_issued` and `not_allowed`** are new values of the `reason` field of the validation error of U1. The error type, its code and the three outcome kinds are unchanged.

## Assumptions & Open Questions

- `[assumption]` The text of the summary that the person confirmed was not available; these rules are a rebuilt design. See "Basis of this design".
- `[assumption]` Adding the two reason tokens `not_issued` and `not_allowed` is an additive change for callers: contract C5 fixes the three outcome kinds and says that the Functional Design of this Unit decides which channel and outcome it allows; it does not fix the list of reason tokens.
- `[assumption]` Describing the listing and the updates in the data-model document (BR29.7) belongs to this Unit. `unit-of-work` names only the paragraph on deleted users for this Unit, but the page-size rule refers to a "documented maximum" and U1 documented only what U1 built.
- `[assumption]` Storage reports the state of an item after a write as part of that write (BR23.9, BR24.10), and a query on one partition can read the current state (BR21.11). The storage that U1 uses does both.
- No open question blocks these rules.

