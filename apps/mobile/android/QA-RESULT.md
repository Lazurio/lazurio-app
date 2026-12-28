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

| Test                          | Measured                                                                             | Limit                        | Passed |
| ----------------------------- | ------------------------------------------------------------------------------------ | ---------------------------- | ------ |
| 1. One minute asleep          | first data after … s, own attempt … s, safety net: yes / no                          | to be set by the lead thread |        |
| 2. A quarter of an hour, Doze | first data after … s, own attempt … s, safety net: yes / no; Doze reached: yes / no  | to be set by the lead thread |        |
| 3. A night                    | asleep … h, first data after … s, own attempt … s, safety net: yes / no, battery … % | to be set by the lead thread |        |
| 4. Wi-Fi → mobile data        | first data after … s                                                                 | to be set by the lead thread |        |
| 4. Mobile data → Wi-Fi        | first data after … s                                                                 | to be set by the lead thread |        |
| 5. Airplane mode              | first data after … s                                                                 | to be set by the lead thread |        |
| 6. The system ends the app    | same page: yes / no, first data after … s                                            | to be set by the lead thread |        |
| 7. Force stop                 | still signed in: yes / no                                                            | to be set by the lead thread |        |
| 8. File there                 | same SHA-256: yes / no                                                               | to be set by the lead thread |        |
| 8. File back                  | same SHA-256: yes / no                                                               | to be set by the lead thread |        |
| 9. Access taken away          | last data … s after the removal                                                      | to be set by the lead thread |        |
| 10. Memory in front           | app … MB, page … MB                                                                  | to be set by the lead thread |        |
| 10. Memory in the background  | app … MB, page … MB                                                                  | to be set by the lead thread |        |

- "Pojistka zasáhla" at the top of the result: … ×
- A reload or a new sign-in was needed in tests:
- Anything else that looked wrong:
- The phone is back as it was: yes / no

<details><summary>Výsledek zkoušky</summary>

```text
(the text of the screen, from qa-result.sh or its button Sdílet)
```

</details>
