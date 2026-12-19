# Official announcements

Edit `official-announcements.json` on the default GitHub branch to publish an official message without creating a Release.

```json
{
  "announcements": [
    {
      "id": "maintenance-2026-09-03",
      "title": "Maintenance window",
      "body": "Service will be unavailable for **15 minutes**.",
      "kind": "warning",
      "presentation": "modal",
      "translations": {
        "en": { "title": "Maintenance window", "body": "Service will be unavailable for **15 minutes**." },
        "zh-CN": { "title": "维护窗口", "body": "服务将暂停 **15 分钟**。" }
      }
    }
  ]
}
```

`id` must remain stable, use letters, digits, dots, underscores, or hyphens, and be at most 128 characters. `kind` is `info`, `notice`, or `warning`; `presentation` is `inbox` or `modal`. The Worker validates entries and uses the id to deliver each announcement once to every super administrator.

`translations` is optional. It holds a `title` and `body` for `en` and `zh-CN`; the message center shows the entry for the interface language and falls back to the top-level `title` and `body`, which versions before 2.2.3 always show. Editing the text of a delivered announcement updates it for everyone who received it.
