import pandas as pd
import pytest

from services.data_query.csv_catalog import CatalogError, parse_catalog_csv


def test_common_header_variants_and_utc_times():
    df = parse_catalog_csv("Date,Latitude,Longitude,Magnitude,Depth\n2024-01-01T07:10:22Z,37.5,137.2,7.6,10\n"
                           "2024-01-02 00:00:00,36.0,138.0,4.5,20\n")
    assert list(df["mag"]) == [7.6, 4.5] and df["time"].dt.tz is None
    assert df["time"].iloc[0] == pd.Timestamp("2024-01-01 07:10:22")
    assert df.attrs["skipped"] == 0


def test_epoch_seconds_and_milliseconds_and_other_delimiters():
    s = parse_catalog_csv("time;lat;lon;mag\n1704093022;37.5;137.2;7.6\n")
    ms = parse_catalog_csv("time,lat,lon,mag\n1704093022000,37.5,137.2,7.6\n")
    assert s["time"].iloc[0] == ms["time"].iloc[0] == pd.Timestamp("2024-01-01 07:10:22")


def test_offsets_are_converted_to_utc_and_bad_rows_are_counted_not_fatal():
    df = parse_catalog_csv("time,lat,lon,mag\n2024-01-01T16:10:00+09:00,37,137,7\nnot a date,37,137,5\n2024-01-03,95,137,4\n"
                           "2024-01-04,10,190,3\n")
    assert df["time"].iloc[0] == pd.Timestamp("2024-01-01 07:10:00")
    assert len(df) == 2 and df.attrs["skipped"] == 2
    assert df["lon"].iloc[1] == -170           # 190 E wrapped


def test_missing_columns_are_named():
    with pytest.raises(CatalogError, match="Missing column.*mag"):
        parse_catalog_csv("time,lat,lon\n2024-01-01,1,2\n")
    with pytest.raises(CatalogError, match="No usable rows"):
        parse_catalog_csv("time,lat,lon,mag\nx,y,z,w\n")
