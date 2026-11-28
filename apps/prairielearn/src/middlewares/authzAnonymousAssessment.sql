-- BLOCK select_course_instance_context
SELECT
  to_jsonb(ci.*) AS course_instance,
  to_jsonb(c.*) AS course,
  to_jsonb(i.*) AS institution,
  EXISTS (
    SELECT
      1
    FROM
      assessments AS a
    WHERE
      a.course_instance_id = ci.id
      AND a.deleted_at IS NULL
      AND a.allow_anonymous
      AND NOT a.team_work
  ) AS has_anonymous_assessments
FROM
  course_instances AS ci
  JOIN courses AS c ON (c.id = ci.course_id)
  JOIN institutions AS i ON (i.id = c.institution_id)
WHERE
  ci.id = $course_instance_id
  AND ci.deleted_at IS NULL
  AND c.deleted_at IS NULL;

-- BLOCK select_anonymous_assessment
SELECT
  a.id,
  a.allow_anonymous,
  a.team_work
FROM
  assessments AS a
WHERE
  a.id = $assessment_id
  AND a.course_instance_id = $course_instance_id
  AND a.deleted_at IS NULL;

-- BLOCK select_anonymous_assessment_by_instance
SELECT
  a.id AS assessment_id,
  a.allow_anonymous,
  a.team_work,
  ai.user_id
FROM
  assessment_instances AS ai
  JOIN assessments AS a ON (a.id = ai.assessment_id)
WHERE
  ai.id = $assessment_instance_id
  AND a.course_instance_id = $course_instance_id
  AND a.deleted_at IS NULL;

-- BLOCK select_anonymous_assessment_by_instance_question
SELECT
  a.id AS assessment_id,
  a.allow_anonymous,
  a.team_work,
  ai.user_id
FROM
  instance_questions AS iq
  JOIN assessment_instances AS ai ON (ai.id = iq.assessment_instance_id)
  JOIN assessments AS a ON (a.id = ai.assessment_id)
WHERE
  iq.id = $instance_question_id
  AND a.course_instance_id = $course_instance_id
  AND a.deleted_at IS NULL;
