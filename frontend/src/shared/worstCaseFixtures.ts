// Development-only stress-test fixtures (`break-ui`).
// NEVER import this module from production entrypoints (`admin/main.tsx` or `exam/main.tsx`).

import type { LiveStudentRow, SubmissionRecord } from "./types";

export const WORST_CASE_EMPTY_STUDENTS: SubmissionRecord[] = [];

export const WORST_CASE_SINGLE_EXTREME_STUDENT: SubmissionRecord = {
  id: "sub_extreme_001",
  session_id: "sess_stress_001",
  student_id: "stu_extreme_001",
  student_last_name: "Sant’Ambrogio-Dell’Acqua-di-Monte-Varchi",
  student_first_name: "Massimiliano Alessandro Francesco",
  status: "offline_imported",
  reauth_pending: true,
  extra_minutes: 45,
  started_at: "2026-12-11T08:00:00Z",
  last_saved_at: "2026-12-11T09:14:22Z",
  submitted_at: "2026-12-11T09:15:00Z",
  closed_points: 4.0,
  open_code_points: 6.0,
  final_points: 10.0,
  max_points: 10.0,
  final_grade_tenths: 10.0,
  feedback_summary:
    "Elaborato estremamente dettagliato con gestione completa di edge case, stringhe Unicode (èàùòì €) e test di overflow UI su colonna stretta.",
  grading_status: "reviewed",
};

export const WORST_CASE_CLASSROOM_35: LiveStudentRow[] = Array.from(
  { length: 35 },
  (_, idx) => ({
    id: `sub_35_${idx + 1}`,
    session_id: "sess_stress_001",
    student_id: `stu_35_${idx + 1}`,
    student_last_name:
      idx === 0
        ? "Di-Girolamo-Capponi-Marchetti-Longhi"
        : `Studente${String(idx + 1).padStart(2, "0")}`,
    student_first_name: idx === 0 ? "Bartolomeo" : "Giulia",
    status:
      idx % 4 === 0
        ? "in_progress"
        : idx % 4 === 1
          ? "submitted"
          : idx % 4 === 2
            ? "late"
            : "not_started",
    reauth_pending: idx === 2,
    extra_minutes: idx % 5 === 0 ? 15 : 0,
    started_at: "2026-12-11T08:00:00Z",
    last_saved_at: "2026-12-11T08:42:10Z",
    submitted_at: idx % 4 === 1 ? "2026-12-11T08:55:00Z" : null,
    answered_count: idx % 8,
    total_questions: 8,
    client_events:
      idx === 3
        ? [
            { event: "window_blur", at: "2026-12-11T08:12:00Z" },
            { event: "paste_event", at: "2026-12-11T08:15:00Z", chars: 240 },
          ]
        : [],
    pin_locked: idx === 4,
    closed_points: 2.0,
    open_code_points: 0.0,
    final_points: 2.0,
    max_points: 10.0,
    final_grade_tenths: null,
    grading_status: "ungraded",
  })
);
