-- BLOCK enable_anonymous_on_assessment
UPDATE assessments
SET
  allow_anonymous = $allow_anonymous
WHERE
  id = $assessment_id;

-- BLOCK count_anonymous_users
SELECT
  count(*)::integer
FROM
  users
WHERE
  is_anonymous;

-- BLOCK select_anonymous_users
SELECT
  *
FROM
  users
WHERE
  is_anonymous
ORDER BY
  id ASC;

-- BLOCK select_assessment_instance_by_id
SELECT
  *
FROM
  assessment_instances
WHERE
  id = $id;

-- BLOCK select_first_instance_question_for_instance
SELECT
  iq.id
FROM
  instance_questions AS iq
  JOIN assessment_questions AS aq ON (aq.id = iq.assessment_question_id)
  JOIN questions AS q ON (q.id = aq.question_id)
WHERE
  iq.assessment_instance_id = $assessment_instance_id
  AND q.qid = 'addNumbers'
LIMIT
  1;

-- BLOCK select_latest_variant_for_instance_question
SELECT
  *
FROM
  variants
WHERE
  instance_question_id = $instance_question_id
ORDER BY
  id DESC
LIMIT
  1;

-- BLOCK select_submissions_by_assessment_instance
SELECT
  s.*
FROM
  submissions AS s
  JOIN variants AS v ON (v.id = s.variant_id)
  JOIN instance_questions AS iq ON (iq.id = v.instance_question_id)
WHERE
  iq.assessment_instance_id = $assessment_instance_id
ORDER BY
  s.id ASC;

-- BLOCK count_client_fingerprints_for_user
SELECT
  count(*)::integer
FROM
  client_fingerprints
WHERE
  user_id = $user_id;

-- BLOCK count_page_view_logs_for_user
SELECT
  count(*)::integer
FROM
  page_view_logs
WHERE
  user_id = $user_id
  OR authn_user_id = $user_id;
