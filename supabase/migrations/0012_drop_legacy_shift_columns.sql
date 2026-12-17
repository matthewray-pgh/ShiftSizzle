-- Removes the name-keyed shift columns that 0011 replaced with
-- locations.shift_defs. Run this only after 0011 has been checked on a test
-- project and the app that reads shift_defs is live: an older app still
-- writes these columns and would fail once they are gone.
--
-- organizations.shift_types / shift_times are the copies 0007 left behind
-- when shift settings moved to locations.

alter table locations drop column shift_types, drop column shift_times;
alter table organizations drop column shift_types, drop column shift_times;
