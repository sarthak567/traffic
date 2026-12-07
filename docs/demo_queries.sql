-- Demo queries for the traffic-ai-system review.
--
-- The view `vehicle_totals` (created with the schema, also in database/schema.sql) exposes the
-- measurements WITHOUT the four approaches: timestamp, totals, car/bus/truck/motorcycle, density,
-- occupancy, congestion. Use it for every query you show; the per-approach columns still exist in
-- traffic_measurements because the signal controller needs them, they are just not displayed.
--
--   select * from vehicle_totals order by timestamp desc limit 20;
--   select * from vehicle_totals where session_id = 'sess_1e077ca79a' order by timestamp;
--
-- How to use: open the live database browser
--     uv tool run --from datasette datasette data/traffic.db --port 8001
--   http://127.0.0.1:8001/traffic  ->  "Execute SQL" box, paste any statement below.
-- The same statements run in any SQLite client (`sqlite3 data/traffic.db`).
--
-- Second-by-second demo: upload a video on /monitor with "measurement interval" = 1 s.
-- Then every row below is one second of that video, so "how many cars at second 12" is a
-- plain WHERE clause. With the default 5 s interval the rows are 5-second aggregates
-- (identical schema, `offset_seconds` steps by 5).

-- ---------------------------------------------------------------------------
-- 0. Which sessions exist, and at what resolution were they measured?
-- ---------------------------------------------------------------------------
select session_id,
       video_name,
       status,
       interval_seconds as row_seconds,
       json_extract(summary, '$.duration_s')            as video_s,
       json_extract(summary, '$.total_unique_vehicles') as unique_tracks,
       json_extract(summary, '$.moving_vehicles')       as moving,
       json_extract(summary, '$.stationary_vehicles')   as parked,
       json_extract(summary, '$.alerts_count')          as alerts,
       created_at
from traffic_sessions
order by created_at desc;

-- ---------------------------------------------------------------------------
-- 1. The whole video, second by second (offset = seconds from the first frame)
-- ---------------------------------------------------------------------------
select offset_seconds,
       timestamp,
       total_vehicles,
       north_count, south_count, east_count, west_count,
       json_extract(class_counts, '$.car')        as car,
       json_extract(class_counts, '$.bus')        as bus,
       json_extract(class_counts, '$.truck')      as truck,
       json_extract(class_counts, '$.motorcycle') as motorcycle,
       north_density, south_density, east_density, west_density,
       round(occupancy, 3) as occupancy,
       congestion_status,
       line_crossings
from traffic_measurements
where session_id = (select session_id from traffic_sessions where status = 'completed'
                    order by created_at desc limit 1)
order by offset_seconds;

-- ---------------------------------------------------------------------------
-- 2. "How many cars were there at second 12?" (change 12 to any second)
-- ---------------------------------------------------------------------------
select offset_seconds,
       timestamp,
       total_vehicles,
       north_count, south_count, east_count, west_count,
       json_extract(class_counts, '$.car')   as car,
       json_extract(class_counts, '$.bus')   as bus,
       json_extract(class_counts, '$.truck') as truck
from traffic_measurements
where session_id = (select session_id from traffic_sessions where status = 'completed'
                    order by created_at desc limit 1)
  and offset_seconds = 12;

-- ---------------------------------------------------------------------------
-- 3. A time window: everything between second 5 and second 10
-- ---------------------------------------------------------------------------
select offset_seconds, timestamp, total_vehicles,
       north_count, south_count, east_count, west_count
from traffic_measurements
where session_id = (select session_id from traffic_sessions where status = 'completed'
                    order by created_at desc limit 1)
  and offset_seconds between 5 and 10
order by offset_seconds;

-- ---------------------------------------------------------------------------
-- 4. Busiest seconds of the clip (peak = how many vehicles were on screen)
-- ---------------------------------------------------------------------------
select offset_seconds, timestamp, total_vehicles, congestion_status
from traffic_measurements
where session_id = (select session_id from traffic_sessions where status = 'completed'
                    order by created_at desc limit 1)
order by total_vehicles desc
limit 5;

-- ---------------------------------------------------------------------------
-- 5. Vehicle-seconds in view (integral of the count curve), plus totals
--    running_vehicle_seconds = sum of the count up to that second
-- ---------------------------------------------------------------------------
select offset_seconds,
       timestamp,
       total_vehicles,
       sum(total_vehicles) over (order by offset_seconds) as running_vehicle_seconds
from traffic_measurements
where session_id = (select session_id from traffic_sessions where status = 'completed'
                    order by created_at desc limit 1)
order by offset_seconds;

-- ---------------------------------------------------------------------------
-- 6. Same data re-bucketed to 5 s windows (useful if the clip was measured at 1 s)
-- ---------------------------------------------------------------------------
select cast(offset_seconds / 5 as int) * 5          as window_start_s,
       round(avg(total_vehicles), 1)                as avg_vehicles,
       max(total_vehicles)                          as peak_vehicles,
       sum(json_extract(class_counts, '$.car'))     as car_sightings,
       sum(json_extract(class_counts, '$.bus'))     as bus_sightings,
       sum(json_extract(class_counts, '$.truck'))   as truck_sightings
from traffic_measurements
where session_id = (select session_id from traffic_sessions where status = 'completed'
                    order by created_at desc limit 1)
group by 1
order by 1;

-- ---------------------------------------------------------------------------
-- 7. Time-accuracy check: every step must equal the interval and the timestamps
--    must agree with the offsets (worst_clock_drift_s = 0 means the data is exact)
-- ---------------------------------------------------------------------------
with steps as (
  select coalesce(session_id, scenario_id) as source,
         timestamp,
         offset_seconds - lag(offset_seconds) over (
             partition by coalesce(session_id, scenario_id) order by timestamp) as step_s,
         round((julianday(timestamp) - julianday(lag(timestamp) over (
             partition by coalesce(session_id, scenario_id) order by timestamp))) * 86400.0, 1) as clock_s
  from traffic_measurements)
select source,
       count(*)                        as records,
       min(step_s)                     as min_step_s,
       max(step_s)                     as max_step_s,
       max(abs(clock_s - step_s))      as worst_clock_drift_s
from steps
group by source
order by records desc;

-- ---------------------------------------------------------------------------
-- 8. When alerts fired, second by second
-- ---------------------------------------------------------------------------
select timestamp, offset_seconds, alert_type, severity, direction, message
from traffic_alerts
where session_id = (select session_id from traffic_sessions where status = 'completed'
                    order by created_at desc limit 1)
order by offset_seconds;

-- ---------------------------------------------------------------------------
-- 9. Signal control: which direction had green, with real clock times
-- ---------------------------------------------------------------------------
select direction, signal_state, start_timestamp, end_timestamp, round(duration, 1) as duration_s
from signal_history
where run_id = (select run_id from signal_runs where num_decisions > 5
                order by created_at desc limit 1)
  and signal_state != 'red'
order by start_timestamp
limit 20;

-- ---------------------------------------------------------------------------
-- 10. Why the controller chose that phase (one row per decision)
-- ---------------------------------------------------------------------------
select seq, timestamp, decision_type, selected_direction, green_duration, decision_reason
from signal_decisions
where run_id = (select run_id from signal_runs where num_decisions > 5
                order by created_at desc limit 1)
order by seq
limit 15;

-- ---------------------------------------------------------------------------
-- 11. Adaptive vs fixed-time on the same demand
-- ---------------------------------------------------------------------------
select run_id,
       source_name,
       num_decisions,
       round(json_extract(metrics, '$.avg_wait_s'), 2)          as adaptive_avg_wait_s,
       round(json_extract(baseline_metrics, '$.avg_wait_s'), 2) as fixed_avg_wait_s,
       round(100.0 * (json_extract(baseline_metrics, '$.avg_wait_s')
                    - json_extract(metrics, '$.avg_wait_s'))
             / json_extract(baseline_metrics, '$.avg_wait_s'), 1) as improvement_pct,
       substr(decision_hash, 1, 12) as decision_hash
from signal_runs
order by created_at desc;
