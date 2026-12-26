from tryke import expect, test


@test
def passes():
    expect(1).to_equal(1)


@test
def fails():
    expect(1).to_equal(2)
