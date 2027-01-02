# Template of a result

Copy everything below the line into one comment in the pull request. Leave out addresses, host names, accounts, keys and pictures of content.

---

**Trial on a phone**

- Commit:
- Run of the workflow:
- SHA-256 of the unsigned artifact:
- SHA-256 of the signed app:
- Phone and its system (`getprop`):
- Lock screen with a PIN: yes / no
- Date and time in UTC, from – to:

The limits are the proposed ones of the plan. The product owner confirms them, so "within" is no approval.

**Returns.** One number for each attempt, in seconds and in their order. The first message is the one of the film and has the limit; the first data is the app's own number and has none. "Within 10 s" counts an attempt whose number plus the time between two pictures is at most 10 s. Mark one that is not decided (QA.md, step 5) with a question mark and repeat it. Mark an attempt in which the safety net acted with P, and one whose page did not come back by itself with X.

| Test                         | First message, s | Longest | Within 10 s | First data, s | Longest |
| ---------------------------- | ---------------- | ------- | ----------- | ------------- | ------- |
| 1. One minute asleep, 10×    |                  |         | … of 10     |               |         |
| 2. A quarter of an hour, 10× |                  |         | … of 10     |               |         |
| 2. An hour, 10×              |                  |         | … of 10     |               |         |
| 4. Wi-Fi → mobile data, 10×  |                  |         | … of 10     |               |         |
| 4. Mobile data → Wi-Fi, 10×  |                  |         | … of 10     |               |         |
| 5. Airplane mode, 10×        |                  |         | … of 10     |               |         |

| How exact the first message is                                  | Films by the phone, s | Nights, s |
| --------------------------------------------------------------- | --------------------- | --------- |
| Longest gap between two lines                                   |                       |           |
| Time between two pictures                                       | 0.5                   |           |
| The Environment's offset and "give or take", before the round   |                       |           |
| The Environment's offset and "give or take", after the round    |                       |           |
| The phone's offset and "give or take", the largest of the round |                       | –         |
| The clock on the computer's screen                              | –                     | 0.1       |

Attempts of test 2 in which `get deep` did not print `IDLE`:

**Nights**

| Night           | On the battery, h | Asleep, h | Battery before → after | Points per hour | First message, s | First data, s | Safety net |
| --------------- | ----------------- | --------- | ---------------------- | --------------- | ---------------- | ------------- | ---------- |
| With the app, 1 |                   |           |                        |                 |                  |               | yes / no   |
| With the app, 2 |                   |           |                        |                 |                  |               | yes / no   |
| With the app, 3 |                   |           |                        |                 |                  |               | yes / no   |
| Without the app |                   |           |                        |                 | –                | –             | –          |

The night without the app printed `stopped` in the evening: yes / no, and in the morning: yes / no. With a no it does not count.

More battery than without the app, over a night of the same length: … points (proposed limit 3).

**Memory, MB**

| When                           | App | Page |
| ------------------------------ | --- | ---- |
| After the start                |     |      |
| After 5 returns                |     |      |
| After 10 returns               |     |      |
| After an hour of work          |     |      |
| After two hours of work        |     |      |
| After 10 minutes in background |     |      |

The system ended the app in front: … × (proposed limit 0).

**The rest**

| Test                       | Measured                                  |
| -------------------------- | ----------------------------------------- |
| 6. The system ends the app | same page: yes / no, first data after … s |
| 7. Force stop              | still signed in: yes / no                 |
| 8. File there              | same SHA-256: yes / no                    |
| 8. File back               | same SHA-256: yes / no                    |
| 9. Access taken away       | last data … s after the removal           |

- Messages lost: … , messages that came twice: … , out of …
- What was not measured, and why:
- "Pojistka zasáhla" at the top of the result: … ×
- A reload or a new sign-in was needed in tests:
- Anything else that looked wrong:
- The phone is back as it was: yes / no

<details><summary>Výsledek zkoušky</summary>

```text
(the text of the screen, from qa-result.sh or its button Sdílet)
```

</details>
