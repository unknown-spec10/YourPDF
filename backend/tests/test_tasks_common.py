"""Golden tests for task path helpers.

Pure path resolution, no mocks of the units under test,
no network, no Redis.
"""

import os

from app.tasks.common import BACKEND_ROOT, output_filename, resolve_path, resolve_paths


def test_resolve_path_relative_stays_under_backend_root():
    resolved = resolve_path("tmp/foo.pdf")
    assert resolved == os.path.abspath(os.path.join(BACKEND_ROOT, "tmp/foo.pdf"))
    assert resolved.startswith(os.path.abspath(BACKEND_ROOT))


def test_resolve_path_normalizes_backslashes():
    assert resolve_path("tmp\\foo.pdf") == resolve_path("tmp/foo.pdf")


def test_resolve_path_absolute_returned_without_rebasing():
    absolute = os.path.abspath(os.path.join(BACKEND_ROOT, "tmp", "bar.pdf"))
    assert resolve_path(absolute) == absolute.replace("\\", "/")


def test_resolve_paths_handles_mixed_relative_and_absolute():
    absolute = os.path.abspath(os.path.join(BACKEND_ROOT, "static", "baz.pdf"))
    assert resolve_paths(["tmp/a.pdf", absolute]) == [
        resolve_path("tmp/a.pdf"),
        resolve_path(absolute),
    ]


def test_output_filename_puts_the_operation_first():
    assert (
        output_filename("compressed", "quarterly report.pdf", extension=".pdf")
        == "compressed_quarterly report.pdf"
    )
    assert (
        output_filename("merged", "doc1.pdf", extension=".pdf") == "merged_doc1.pdf"
    )
    assert (
        output_filename("converted", "notes.md", extension=".pdf")
        == "converted_notes.pdf"
    )


def test_output_filename_keeps_inner_dots_and_drops_directories():
    assert (
        output_filename("rotated", "report.v2.final.pdf", extension=".pdf")
        == "rotated_report.v2.final.pdf"
    )
    assert (
        output_filename("rotated", "../../private/report.pdf", extension=".pdf")
        == "rotated_report.pdf"
    )


def test_output_filename_sanitizes_header_breaking_characters():
    assert (
        output_filename('protected', 'a"b\nc.pdf', extension=".pdf")
        == "protected_a_b_c.pdf"
    )
    assert (
        output_filename("unlocked", "  ..  ", extension=".pdf")
        == "unlocked_document.pdf"
    )


def test_output_filename_falls_back_when_the_upload_has_no_name():
    assert (
        output_filename("workflow", None, extension=".pdf") == "workflow_document.pdf"
    )
    assert (
        output_filename("images", None, extension=".zip", fallback_stem="pages")
        == "images_pages.zip"
    )